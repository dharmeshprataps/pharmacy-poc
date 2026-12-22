import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import request from 'supertest'
import { authHeaders, DEMO, login, makeHarness, type TestHarness } from '../helpers/app'
import { newId } from '../../src/server/db'
import {
  addCustomerPayment,
  addLedgerEntry,
  addLot,
  addSale,
  businessDateOf,
  createOtherStore,
  createProduct,
  createSupplier,
  movementCount,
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

async function createCustomerApi(body: Record<string, unknown>, session = owner): Promise<any> {
  const res = await request(h.app).post('/api/customers').set(authHeaders(session)).send(body)
  expect(res.status).toBe(200)
  return res.body
}

describe('CRM-01 minimal customer profiles, purchase history and credit ledger', () => {
  it('creates, searches by name/phone/id, detects duplicate phone/gstin, edits, archives/restores, audits and enforces store scope', async () => {
    const created = await createCustomerApi(
      { name: 'Asha Synthetic', phone: '9876500011', type: 'individual', state: '27', address: '1 Synthetic Road', creditLimitPaise: 50000, consent: true, notes: 'Prefers evening pickup' },
      cashier,
    )
    expect(created).toMatchObject({
      name: 'Asha Synthetic', phone: '9876500011', gstin: null, type: 'individual', stateCode: '27',
      address: '1 Synthetic Road', creditLimitPaise: 50000, consentReminders: true, active: true, balancePaise: 0, outstandingPaise: 0,
    })
    const id = created.id

    // Search by approved contact fields and by id.
    for (const q of ['Asha', '9876500011', id, '9876']) {
      const found = await request(h.app).get(`/api/customers?q=${encodeURIComponent(q)}`).set(authHeaders(cashier))
      expect(found.status).toBe(200)
      expect(found.body.items.some((c: any) => c.id === id)).toBe(true)
    }
    const none = await request(h.app).get('/api/customers?q=nobody-matches-this').set(authHeaders(cashier))
    expect(none.body.total).toBe(0)
    expect(none.body.items).toEqual([])

    // Duplicate phone (normalised across spaces) => 409 with existing record; explicit override allowed.
    const dupPhone = await request(h.app).post('/api/customers').set(authHeaders(owner)).send({ name: 'Different Name', phone: '98765 00011' })
    expect(dupPhone.status).toBe(409)
    expect(dupPhone.body.error.code).toBe('DUPLICATE_CUSTOMER')
    expect(dupPhone.body.error.details).toMatchObject({ existingId: id, matchedOn: 'phone' })
    const override = await request(h.app).post('/api/customers').set(authHeaders(owner)).send({ name: 'Family Member Synthetic', phone: '9876500011', allowDuplicate: true })
    expect(override.status).toBe(200)
    expect(override.body.id).not.toBe(id)

    // Duplicate GSTIN => 409; invalid GSTIN / phone => 400.
    const business = await createCustomerApi({ name: 'Synthetic Traders', phone: '9876500022', gstin: '27ABCDE1234F1Z5', type: 'business' })
    expect(business).toMatchObject({ gstin: '27ABCDE1234F1Z5', stateCode: '27', type: 'business' })
    const dupGstin = await request(h.app).post('/api/customers').set(authHeaders(owner)).send({ name: 'Another Traders', phone: '9876500023', gstin: '27ABCDE1234F1Z5', type: 'business' })
    expect(dupGstin.status).toBe(409)
    expect(dupGstin.body.error.details.matchedOn).toBe('gstin')
    expect((await request(h.app).post('/api/customers').set(authHeaders(owner)).send({ name: 'Bad GST', gstin: 'NOTAGSTIN' })).body.error.code).toBe('INVALID_GSTIN')
    expect((await request(h.app).post('/api/customers').set(authHeaders(owner)).send({ name: 'Bad Phone', phone: 'abc' })).body.error.code).toBe('INVALID_PHONE')
    expect((await request(h.app).post('/api/customers').set(authHeaders(owner)).send({ name: '' })).status).toBe(400)

    // Edit profile fields; reject an edit that collides with another phone.
    const patched = await request(h.app).patch(`/api/customers/${id}`).set(authHeaders(cashier)).send({ name: 'Asha Synthetic Updated', creditLimitPaise: 75000, consent: false, address: '2 Synthetic Road' })
    expect(patched.status).toBe(200)
    expect(patched.body).toMatchObject({ name: 'Asha Synthetic Updated', creditLimitPaise: 75000, consentReminders: false, address: '2 Synthetic Road' })
    const collide = await request(h.app).patch(`/api/customers/${id}`).set(authHeaders(owner)).send({ phone: '9876500022' })
    expect(collide.status).toBe(409)
    expect(collide.body.error.code).toBe('DUPLICATE_CUSTOMER')
    expect((await request(h.app).patch(`/api/customers/${id}`).set(authHeaders(owner)).send({ gstin: 'BAD' })).status).toBe(400)

    // Archive and restore, with filtered listing.
    const archived = await request(h.app).post(`/api/customers/${id}/archive`).set(authHeaders(owner))
    expect(archived.status).toBe(200)
    expect(archived.body.active).toBe(false)
    const inactive = await request(h.app).get('/api/customers?q=Asha%20Synthetic%20Updated&active=false').set(authHeaders(owner))
    expect(inactive.body.items.map((c: any) => c.id)).toEqual([id])
    const activeOnly = await request(h.app).get('/api/customers?q=Asha%20Synthetic%20Updated&active=true').set(authHeaders(owner))
    expect(activeOnly.body.total).toBe(0)
    const restored = await request(h.app).patch(`/api/customers/${id}`).set(authHeaders(owner)).send({ active: true })
    expect(restored.status).toBe(200)
    expect(restored.body.active).toBe(true)

    const audit = h.db.prepare("SELECT action FROM audit_events WHERE entity_type = 'customer' AND entity_id = ? ORDER BY rowid").all(id) as Array<{ action: string }>
    expect(audit.map((a) => a.action)).toEqual(['customer.created', 'customer.updated', 'customer.archived', 'customer.restored'])

    // Permissions: accountant can read but not edit; unauthenticated cannot read.
    expect((await request(h.app).get(`/api/customers/${id}`).set(authHeaders(accountant))).status).toBe(200)
    expect((await request(h.app).post('/api/customers').set(authHeaders(accountant)).send({ name: 'Forbidden Customer' })).status).toBe(403)
    expect((await request(h.app).patch(`/api/customers/${id}`).set(authHeaders(accountant)).send({ name: 'Nope' })).status).toBe(403)
    expect((await request(h.app).get('/api/customers')).status).toBe(401)

    // Store scope: another store's customer is invisible to search and direct lookup.
    const otherStoreId = createOtherStore(h, 'OTHER-CRM-STORE')
    const now = h.now().toISOString()
    const otherCustomerId = newId()
    h.db
      .prepare(
        `INSERT INTO customers(id, store_id, name, phone, customer_type, credit_limit_paise, active, consent_reminders, created_at, updated_at)
         VALUES (?, ?, 'Other Store Secret', '9000009999', 'individual', 0, 1, 0, ?, ?)`,
      )
      .run(otherCustomerId, otherStoreId, now, now)
    const otherSearch = await request(h.app).get('/api/customers?q=Other%20Store%20Secret').set(authHeaders(owner))
    expect(otherSearch.body.total).toBe(0)
    const otherPhone = await request(h.app).get('/api/customers?q=9000009999').set(authHeaders(owner))
    expect(otherPhone.body.total).toBe(0)
    const otherDirect = await request(h.app).get(`/api/customers/${otherCustomerId}`).set(authHeaders(owner))
    expect(otherDirect.status).toBe(404)
  })

  it('shows purchase history, signed ledger and receipt allocations with exact outstanding; cashier gets minimal fields, pharmacist gets line items', async () => {
    const customer = await createCustomerApi({ name: 'Ledger Synthetic', phone: '9876500033', notes: 'Synthetic preference note', address: '3 Ledger Lane' })
    const customerId = customer.id
    const product = h.db.prepare("SELECT id FROM products WHERE store_id = ? AND sku_code = 'DEMO-PARA-500'").get(storeIdOf(h)) as { id: string }
    const sale = addSale(h, {
      customerId,
      businessDate: '2026-12-20',
      totalPaise: 100000,
      lines: [{ productId: product.id, qtyBase: 5, lineTotalPaise: 100000 }],
    })
    const invoiceEntryId = addLedgerEntry(h, {
      partyType: 'customer',
      partyId: customerId,
      entryType: 'sale',
      docType: 'sale',
      docId: sale.saleId,
      docNo: sale.invoiceNo,
      docDate: '2026-12-20',
      amountPaise: 100000,
      description: 'Synthetic credit sale',
    })

    const before = await request(h.app).get(`/api/customers/${customerId}`).set(authHeaders(owner))
    expect(before.status).toBe(200)
    expect(before.body).toMatchObject({ outstandingPaise: 100000, balancePaise: 100000, rxDetailsIncluded: true, salesTotal: 1 })
    expect(before.body.sales).toHaveLength(1)
    expect(before.body.sales[0]).toMatchObject({ id: sale.saleId, invoiceNo: sale.invoiceNo, businessDate: '2026-12-20', totalPaise: 100000, status: 'posted', itemCount: 1 })
    expect(before.body.sales[0].items).toHaveLength(1)
    expect(before.body.sales[0].items[0]).toMatchObject({ productId: product.id, qtyBase: 5, schedule: 'otc', lineTotalPaise: 100000 })
    expect(before.body.sales[0].items[0].productName).toContain('Demo Para 500')
    expect(before.body.ledger.entries).toHaveLength(1)
    expect(before.body.ledger.entries[0]).toMatchObject({ id: invoiceEntryId, amountPaise: 100000, allocatedPaise: 0, outstandingPaise: 100000 })

    // Partial payment of 40000: balance drops to 60000 and the receipt is linked through an allocation.
    const payment = addCustomerPayment(h, { customerId, amountPaise: 40000, allocateToEntryId: invoiceEntryId, reference: 'UPI-REF-001', mode: 'upi', businessDate: '2026-12-21' })
    const partial = await request(h.app).get(`/api/customers/${customerId}`).set(authHeaders(owner))
    expect(partial.body).toMatchObject({ outstandingPaise: 60000, balancePaise: 60000 })
    expect(partial.body.ledger.entries).toHaveLength(2)
    expect(partial.body.ledger.entries.find((e: any) => e.id === invoiceEntryId)).toMatchObject({ amountPaise: 100000, allocatedPaise: 40000, outstandingPaise: 60000 })
    expect(partial.body.ledger.entries.find((e: any) => e.id === payment.entryId)).toMatchObject({ entryType: 'payment', amountPaise: -40000, outstandingPaise: 0 })
    expect(partial.body.ledger.allocations).toHaveLength(1)
    expect(partial.body.ledger.allocations[0]).toMatchObject({ id: payment.allocationId, paymentId: payment.paymentId, entryId: invoiceEntryId, amountPaise: 40000 })
    expect(partial.body.ledger.allocations[0].payment).toMatchObject({ mode: 'upi', reference: 'UPI-REF-001', status: 'confirmed', businessDate: '2026-12-21', amountPaise: 40000 })
    expect(partial.body.payments).toHaveLength(1)
    expect(partial.body.payments[0]).toMatchObject({ id: payment.paymentId, amountPaise: 40000, mode: 'upi', reference: 'UPI-REF-001', status: 'confirmed' })
    expect(partial.body.ledger).toMatchObject({ balancePaise: 60000, outstandingPaise: 60000, debitsPaise: 100000, creditsPaise: 40000, allocatedPaise: 40000 })

    // Full settlement => zero balance, invoice fully allocated, two receipt links.
    addCustomerPayment(h, { customerId, amountPaise: 60000, allocateToEntryId: invoiceEntryId, reference: 'CASH-RCPT-002', mode: 'cash', businessDate: '2026-12-22' })
    const settled = await request(h.app).get(`/api/customers/${customerId}`).set(authHeaders(owner))
    expect(settled.body).toMatchObject({ outstandingPaise: 0, balancePaise: 0 })
    expect(settled.body.ledger.entries.find((e: any) => e.id === invoiceEntryId)).toMatchObject({ allocatedPaise: 100000, outstandingPaise: 0 })
    expect(settled.body.ledger.allocations).toHaveLength(2)
    expect(settled.body.payments.map((p: any) => p.reference).sort()).toEqual(['CASH-RCPT-002', 'UPI-REF-001'])
    // Search reflects the exact due amount.
    const searched = await request(h.app).get('/api/customers?q=9876500033').set(authHeaders(owner))
    expect(searched.body.items[0]).toMatchObject({ id: customerId, outstandingPaise: 0, balancePaise: 0 })

    // Cashier sees minimal purchase fields: no line items, no schedules/Rx-adjacent detail, no free-text notes.
    const forCashier = await request(h.app).get(`/api/customers/${customerId}`).set(authHeaders(cashier))
    expect(forCashier.status).toBe(200)
    expect(forCashier.body.rxDetailsIncluded).toBe(false)
    expect(forCashier.body.notes).toBeNull()
    expect(forCashier.body.sales).toHaveLength(1)
    expect(forCashier.body.sales[0].items).toBeUndefined()
    expect(forCashier.body.sales[0]).toMatchObject({ id: sale.saleId, invoiceNo: sale.invoiceNo, businessDate: '2026-12-20', totalPaise: 100000, status: 'posted', itemCount: 1 })
    expect(JSON.stringify(forCashier.body)).not.toContain('Demo Para 500')
    expect(JSON.stringify(forCashier.body)).not.toContain('"schedule"')
    expect(JSON.stringify(forCashier.body)).not.toContain('Synthetic preference note')
    // Pharmacist (rx.read) gets the item detail and non-medical profile note.
    const forPharmacist = await request(h.app).get(`/api/customers/${customerId}`).set(authHeaders(pharmacist))
    expect(forPharmacist.body.rxDetailsIncluded).toBe(true)
    expect(forPharmacist.body.sales[0].items).toHaveLength(1)
    expect(forPharmacist.body.notes).toBe('Synthetic preference note')
    // Customer profile never carries prescription data/attachments.
    expect(JSON.stringify(forPharmacist.body)).not.toContain('prescription_id')
    expect(JSON.stringify(forPharmacist.body)).not.toContain('attachments')
  })
})

describe('CRM-02 customer requests through shortage, receipt and fulfillment', () => {
  async function requestFixture(sku: string, qtyBase: number, stockBase: number) {
    const supplierId = createSupplier(h, { code: `C-REQ-${sku}`, leadTimeDays: 2 })
    const productId = createProduct(h, { sku: `C-REQ-${sku}`, name: `Request Product ${sku}`, packSize: 10, purchaseFactor: 10 })
    const lotId = addLot(h, { productId, supplierId, expiryDate: '2027-06-30', qtyBase: stockBase, costPaisePerBase: 500, batchNo: `REQ-${sku}` })
    const customer = await createCustomerApi({ name: `Request Customer ${sku}`, phone: '9876500044' })
    return { supplierId, productId, lotId, customerId: customer.id }
  }

  it('moves waiting -> partially ready (3 of 5) -> ready after receipt; completion links the invoice once without double counting stock', async () => {
    const { productId, lotId, customerId } = await requestFixture('FLOW', 5, 3)
    const movementsAtStart = movementCount(h)

    const created = await request(h.app)
      .post('/api/customer-requests')
      .set(authHeaders(cashier))
      .send({ customerId, productId, qtyBase: 5, source: 'phone', notes: 'Call when ready' })
    expect(created.status).toBe(200)
    expect(created.body).toMatchObject({
      customerId, customerName: 'Request Customer FLOW', customerPhone: '9876500044', productId, qtyBase: 5,
      status: 'waiting', source: 'phone', readyQtyBase: 0, completedSaleId: null, availableSaleableBase: 3,
    })
    expect(created.body.shortageId).toBeTruthy()
    expect(created.body.shortageStatus).toBe('open')
    const requestId = created.body.id
    // Request is not a sale: no stock moved by creation.
    expect(saleableOf(h, lotId)).toBe(3)
    expect(movementCount(h)).toBe(movementsAtStart)
    // A linked open shortage row is in the shortage book with the request id.
    const shortages = await request(h.app).get(`/api/shortages?productId=${productId}`).set(authHeaders(owner))
    expect(shortages.body.total).toBe(1)
    expect(shortages.body.items[0]).toMatchObject({ id: created.body.shortageId, productId, qtyBase: 5, customerRequestId: requestId, status: 'open' })

    // Only 3 units arrived: partially ready reserves all 3 and retains the 2-unit remainder.
    const partial = await request(h.app).patch(`/api/customer-requests/${requestId}`).set(authHeaders(cashier)).send({ status: 'partially_ready' })
    expect(partial.status).toBe(200)
    expect(partial.body).toMatchObject({ status: 'partially_ready', qtyBase: 5, readyQtyBase: 3, availableSaleableBase: 0 })
    expect(partial.body.reservations).toHaveLength(1)
    expect(partial.body.reservations[0]).toMatchObject({ lotId, qtyBase: 3, status: 'active' })
    expect(saleableOf(h, lotId)).toBe(0)
    expect(stateBalance(h, lotId, 'reserved')).toBe(3)
    const reservationId = partial.body.reservations[0].id
    // Shortage stays open while the remainder is pending.
    expect(partial.body.shortageStatus).toBe('open')

    // Trying to mark fully ready without the remaining 2 units fails and rolls back the release.
    const tooEarly = await request(h.app).patch(`/api/customer-requests/${requestId}`).set(authHeaders(cashier)).send({ status: 'ready' })
    expect(tooEarly.status).toBe(409)
    expect(tooEarly.body.error.code).toBe('INSUFFICIENT_STOCK')
    expect(tooEarly.body.error.details).toMatchObject({ available: 3, requested: 5 })
    expect(saleableOf(h, lotId)).toBe(0)
    expect(stateBalance(h, lotId, 'reserved')).toBe(3)

    // Receipt of the remaining 2 units: mark ready reserves the full 5 across both lots.
    const receiptLot = addLot(h, { productId, supplierId: (h.db.prepare('SELECT supplier_id FROM lots WHERE id = ?').get(lotId) as { supplier_id: string }).supplier_id, expiryDate: '2027-07-31', qtyBase: 2, costPaisePerBase: 500, batchNo: 'REQ-FLOW-B' })
    const ready = await request(h.app).patch(`/api/customer-requests/${requestId}`).set(authHeaders(cashier)).send({ status: 'ready' })
    expect(ready.status).toBe(200)
    expect(ready.body).toMatchObject({ status: 'ready', qtyBase: 5, readyQtyBase: 5, availableSaleableBase: 0 })
    // Reservation history is retained (the old partial row is released); exactly two rows are active.
    const activeReservations = ready.body.reservations.filter((r: any) => r.status === 'active')
    expect(activeReservations).toHaveLength(2)
    expect(activeReservations.map((r: any) => r.qtyBase).sort()).toEqual([2, 3])
    const reservationIds: string[] = activeReservations.map((r: any) => r.id)
    expect(reservationIds).not.toContain(reservationId)
    expect(ready.body.reservations.find((r: any) => r.id === reservationId).status).toBe('released')
    expect(saleableOf(h, lotId)).toBe(0)
    expect(saleableOf(h, receiptLot)).toBe(0)
    expect(stateBalance(h, lotId, 'reserved')).toBe(3)
    expect(stateBalance(h, receiptLot, 'reserved')).toBe(2)

    // The invoice posts stock out of the reserved state (the sale module's stock-out), then completion links it.
    const sale = addSale(h, {
      customerId,
      lines: [{ productId, qtyBase: 5, lineTotalPaise: 50000 }],
      totalPaise: 50000,
      stockOut: [
        { lotId, state: 'reserved', qtyBase: 3 },
        { lotId: receiptLot, state: 'reserved', qtyBase: 2 },
      ],
    })
    const saleMovements = Number((h.db.prepare("SELECT COUNT(*) AS c FROM stock_movements WHERE store_id = ? AND type = 'sale'").get(storeIdOf(h)) as { c: number }).c)
    expect(saleMovements).toBe(2)
    const movementsBeforeComplete = movementCount(h)

    const completed = await request(h.app).post(`/api/customer-requests/${requestId}/complete`).set(authHeaders(cashier)).send({ saleId: sale.saleId })
    expect(completed.status).toBe(200)
    expect(completed.body).toMatchObject({
      status: 'completed', completedSaleId: sale.saleId, readyQtyBase: 0, shortageStatus: 'fulfilled',
      sale: { id: sale.saleId, invoiceNo: sale.invoiceNo, totalPaise: 50000, status: 'posted' },
    })
    expect(completed.body.reservations.filter((r: any) => r.status === 'active')).toHaveLength(0)
    expect(completed.body.reservations.filter((r: any) => r.status === 'consumed')).toHaveLength(2)
    expect(stateBalance(h, lotId, 'reserved')).toBe(0)
    expect(stateBalance(h, receiptLot, 'reserved')).toBe(0)
    expect(saleableOf(h, lotId)).toBe(0)
    expect(saleableOf(h, receiptLot)).toBe(0)
    // Completion itself writes no stock movement and never double counts the sale.
    expect(movementCount(h)).toBe(movementsBeforeComplete)
    expect(Number((h.db.prepare("SELECT COUNT(*) AS c FROM stock_movements WHERE store_id = ? AND type = 'sale'").get(storeIdOf(h)) as { c: number }).c)).toBe(2)
    // Total ledger quantity for the two lots is now zero: 3 + 2 received, 5 sold.
    const totalAllStates = Number((h.db.prepare("SELECT COALESCE(SUM(qty_delta), 0) AS q FROM stock_movements WHERE lot_id IN (?, ?)").get(lotId, receiptLot) as { q: number }).q)
    expect(totalAllStates).toBe(0)

    // Completing again with the same sale is idempotent; a different sale is rejected.
    const repeat = await request(h.app).post(`/api/customer-requests/${requestId}/complete`).set(authHeaders(owner)).send({ saleId: sale.saleId })
    expect(repeat.status).toBe(200)
    expect(repeat.body.duplicate).toBe(true)
    expect(movementCount(h)).toBe(movementsBeforeComplete)
    const secondSale = addSale(h, { customerId, lines: [{ productId, qtyBase: 1, lineTotalPaise: 10000 }], totalPaise: 10000 })
    const conflictComplete = await request(h.app).post(`/api/customer-requests/${requestId}/complete`).set(authHeaders(owner)).send({ saleId: secondSale.saleId })
    expect(conflictComplete.status).toBe(409)
    expect(conflictComplete.body.error.code).toBe('ALREADY_COMPLETED')
    // Completed requests are closed to edits/cancel.
    expect((await request(h.app).patch(`/api/customer-requests/${requestId}`).set(authHeaders(owner)).send({ status: 'waiting' })).status).toBe(409)
    expect((await request(h.app).post(`/api/customer-requests/${requestId}/cancel`).set(authHeaders(owner)).send({})).status).toBe(409)

    // List/filter and audit trail.
    const list = await request(h.app).get(`/api/customer-requests?status=completed&customerId=${customerId}`).set(authHeaders(owner))
    expect(list.body.total).toBe(1)
    expect(list.body.items[0].id).toBe(requestId)
    const audit = h.db.prepare("SELECT action FROM audit_events WHERE entity_type = 'customer_request' AND entity_id = ? ORDER BY rowid").all(requestId) as Array<{ action: string }>
    expect(audit.map((a) => a.action)).toEqual(['customer_request.created', 'customer_request.updated', 'customer_request.updated', 'customer_request.completed'])
    const shortageAudit = h.db.prepare("SELECT action FROM audit_events WHERE entity_type = 'shortage' AND entity_id = ? ORDER BY rowid").all(created.body.shortageId) as Array<{ action: string }>
    expect(shortageAudit.map((a) => a.action)).toEqual(['shortage.created', 'shortage.fulfilled'])
  })

  it('cancel releases only this request reservation, leaves other requests ready and restores unrelated stock; linked shortage is cancelled', async () => {
    const { productId, lotId, customerId } = await requestFixture('CANCEL', 4, 10)
    const reqA = await request(h.app).post('/api/customer-requests').set(authHeaders(cashier)).send({ customerId, productId, qtyBase: 4, source: 'counter' })
    const reqB = await request(h.app).post('/api/customer-requests').set(authHeaders(cashier)).send({ customerId, productId, qtyBase: 3, source: 'counter' })
    expect(reqA.status).toBe(200)
    expect(reqB.status).toBe(200)
    const aId = reqA.body.id
    const bId = reqB.body.id

    const readyA = await request(h.app).patch(`/api/customer-requests/${aId}`).set(authHeaders(owner)).send({ status: 'ready', readyQtyBase: 4 })
    expect(readyA.status).toBe(200)
    expect(readyA.body.status).toBe('ready')
    expect(saleableOf(h, lotId)).toBe(6)
    expect(stateBalance(h, lotId, 'reserved')).toBe(4)
    const readyB = await request(h.app).patch(`/api/customer-requests/${bId}`).set(authHeaders(owner)).send({ status: 'ready', readyQtyBase: 3 })
    expect(readyB.status).toBe(200)
    expect(readyB.body.status).toBe('ready')
    expect(saleableOf(h, lotId)).toBe(3)
    expect(stateBalance(h, lotId, 'reserved')).toBe(7)

    // Cancel A: releases exactly A's 4 units; B stays ready with its 3 reserved.
    const cancelA = await request(h.app).post(`/api/customer-requests/${aId}/cancel`).set(authHeaders(owner)).send({ reason: 'customer bought elsewhere' })
    expect(cancelA.status).toBe(200)
    expect(cancelA.body).toMatchObject({ status: 'cancelled', readyQtyBase: 0, shortageStatus: 'cancelled' })
    expect(cancelA.body.reservations.every((r: any) => r.status === 'released')).toBe(true)
    expect(saleableOf(h, lotId)).toBe(7)
    expect(stateBalance(h, lotId, 'reserved')).toBe(3)
    const afterCancel = await request(h.app).get(`/api/customer-requests/${bId}`).set(authHeaders(owner))
    expect(afterCancel.body).toMatchObject({ status: 'ready', readyQtyBase: 3, shortageStatus: 'open' })
    expect(afterCancel.body.reservations.filter((r: any) => r.status === 'active')).toHaveLength(1)
    expect(afterCancel.body.reservations.find((r: any) => r.status === 'active').qtyBase).toBe(3)

    // Idempotent cancel does not move stock twice.
    const movementsAfterCancel = movementCount(h)
    const cancelAgain = await request(h.app).post(`/api/customer-requests/${aId}/cancel`).set(authHeaders(owner)).send({})
    expect(cancelAgain.status).toBe(200)
    expect(cancelAgain.body.duplicate).toBe(true)
    expect(movementCount(h)).toBe(movementsAfterCancel)
    expect(saleableOf(h, lotId)).toBe(7)

    // Cancel B restores the rest; unrelated stock is back to the original 10 and no stock is lost.
    const cancelB = await request(h.app).post(`/api/customer-requests/${bId}/cancel`).set(authHeaders(owner)).send({})
    expect(cancelB.status).toBe(200)
    expect(cancelB.body.status).toBe('cancelled')
    expect(saleableOf(h, lotId)).toBe(10)
    expect(stateBalance(h, lotId, 'reserved')).toBe(0)
    expect(cancelB.body.shortageStatus).toBe('cancelled')
    expect((await request(h.app).post(`/api/customer-requests/${aId}/cancel`).set(authHeaders(owner)).send({})).body.duplicate).toBe(true)
    expect((await request(h.app).patch(`/api/customer-requests/${aId}`).set(authHeaders(owner)).send({ notes: 'late edit' })).status).toBe(409)
  })

  it('supports contact-only requests without a shortage, ready/waiting transitions, validations and completion guards', async () => {
    const { productId, lotId, customerId } = await requestFixture('MISC', 2, 10)

    // Contact-only request, no shortage row, no customer master record.
    const contactOnly = await request(h.app)
      .post('/api/customer-requests')
      .set(authHeaders(cashier))
      .send({ customerName: 'Walk-in Synthetic', customerPhone: '9000000999', productId, qtyBase: 2, source: 'walkin', createShortage: false })
    expect(contactOnly.status).toBe(200)
    expect(contactOnly.body).toMatchObject({ customerId: null, customerName: 'Walk-in Synthetic', customerPhone: '9000000999', status: 'waiting', shortageId: null, shortageStatus: null })
    const contactId = contactOnly.body.id
    expect((await request(h.app).get(`/api/shortages?productId=${productId}`).set(authHeaders(owner))).body.total).toBe(0)

    // Ready reserves stock; waiting releases it again.
    const ready = await request(h.app).patch(`/api/customer-requests/${contactId}`).set(authHeaders(cashier)).send({ status: 'ready' })
    expect(ready.status).toBe(200)
    expect(ready.body).toMatchObject({ status: 'ready', readyQtyBase: 2, availableSaleableBase: 8 })
    expect(saleableOf(h, lotId)).toBe(8)
    expect(stateBalance(h, lotId, 'reserved')).toBe(2)
    const waiting = await request(h.app).patch(`/api/customer-requests/${contactId}`).set(authHeaders(cashier)).send({ status: 'waiting' })
    expect(waiting.status).toBe(200)
    expect(waiting.body).toMatchObject({ status: 'waiting', readyQtyBase: 0 })
    expect(saleableOf(h, lotId)).toBe(10)
    expect(stateBalance(h, lotId, 'reserved')).toBe(0)

    // Explicit readyQtyBase sets partial vs full readiness and 0 releases.
    const fullViaPartial = await request(h.app).patch(`/api/customer-requests/${contactId}`).set(authHeaders(cashier)).send({ status: 'partially_ready', readyQtyBase: 2 })
    expect(fullViaPartial.body.status).toBe('ready') // full quantity reserved upgrades to ready
    const zeroReady = await request(h.app).patch(`/api/customer-requests/${contactId}`).set(authHeaders(cashier)).send({ status: 'partially_ready', readyQtyBase: 0 })
    expect(zeroReady.body).toMatchObject({ status: 'waiting', readyQtyBase: 0 })
    expect(saleableOf(h, lotId)).toBe(10)

    // Validation and permissions.
    expect((await request(h.app).patch(`/api/customer-requests/${contactId}`).set(authHeaders(cashier)).send({ readyQtyBase: 3 })).body.error.code).toBe('READY_QTY_EXCEEDS_REQUEST')
    expect((await request(h.app).post('/api/customer-requests').set(authHeaders(cashier)).send({ productId, qtyBase: 0 })).status).toBe(400)
    expect((await request(h.app).post('/api/customer-requests').set(authHeaders(cashier)).send({ productId: 'missing', qtyBase: 1 })).status).toBe(404)
    expect((await request(h.app).post('/api/customer-requests').set(authHeaders(cashier)).send({ customerId: 'missing', productId, qtyBase: 1 })).status).toBe(404)
    expect((await request(h.app).post('/api/customer-requests').set(authHeaders(accountant)).send({ productId, qtyBase: 1 })).status).toBe(403)
    expect((await request(h.app).get('/api/customer-requests').set(authHeaders(accountant))).status).toBe(200)
    expect((await request(h.app).get('/api/customer-requests')).status).toBe(401)
    // Stock clerk has shortage.manage and may take a request; no shortage is created when opted out.
    const viaStock = await request(h.app).post('/api/customer-requests').set(authHeaders(stock)).send({ productId, qtyBase: 1, createShortage: false, customerName: 'Desk Synthetic' })
    expect(viaStock.status).toBe(200)
    expect(viaStock.body.shortageId).toBeNull()

    // Completion guards use a customer-linked request so a wrong-customer sale can be detected.
    const linked = await request(h.app).post('/api/customer-requests').set(authHeaders(cashier)).send({ customerId, productId, qtyBase: 2, createShortage: false })
    expect(linked.status).toBe(200)
    const linkedId = linked.body.id
    expect(linked.body).toMatchObject({ customerId, customerName: 'Request Customer MISC', status: 'waiting' })
    expect((await request(h.app).post(`/api/customer-requests/${linkedId}/complete`).set(authHeaders(cashier)).send({})).status).toBe(400)
    expect((await request(h.app).post(`/api/customer-requests/${linkedId}/complete`).set(authHeaders(cashier)).send({ saleId: 'missing-sale' })).status).toBe(404)
    const otherCustomer = await createCustomerApi({ name: 'Other Customer Synthetic', phone: '9876500099' })
    const wrongCustomerSale = addSale(h, { customerId: otherCustomer.id, lines: [{ productId, qtyBase: 2 }] })
    const wrongCustomer = await request(h.app).post(`/api/customer-requests/${linkedId}/complete`).set(authHeaders(cashier)).send({ saleId: wrongCustomerSale.saleId })
    expect(wrongCustomer.status).toBe(409)
    expect(wrongCustomer.body.error.code).toBe('SALE_CUSTOMER_MISMATCH')
    const otherProduct = createProduct(h, { sku: 'C-REQ-OTHER-P', name: 'Other Product', packSize: 10, purchaseFactor: 10 })
    const wrongProductSale = addSale(h, { customerId, lines: [{ productId: otherProduct, qtyBase: 1 }] })
    const wrongProduct = await request(h.app).post(`/api/customer-requests/${linkedId}/complete`).set(authHeaders(cashier)).send({ saleId: wrongProductSale.saleId })
    expect(wrongProduct.status).toBe(409)
    expect(wrongProduct.body.error.code).toBe('SALE_PRODUCT_MISMATCH')
    const voidedSale = addSale(h, { customerId, status: 'voided', lines: [{ productId, qtyBase: 2 }] })
    const voided = await request(h.app).post(`/api/customer-requests/${linkedId}/complete`).set(authHeaders(cashier)).send({ saleId: voidedSale.saleId })
    expect(voided.status).toBe(409)
    expect(voided.body.error.code).toBe('SALE_NOT_POSTED')

    // PATCH with a valid sale also completes (waiting -> completed) and only links once.
    const goodSale = addSale(h, {
      customerId,
      lines: [{ productId, qtyBase: 2, lineTotalPaise: 20000 }],
      totalPaise: 20000,
      stockOut: [{ lotId, state: 'saleable', qtyBase: 2 }],
    })
    const completed = await request(h.app).patch(`/api/customer-requests/${linkedId}`).set(authHeaders(cashier)).send({ status: 'completed', saleId: goodSale.saleId })
    expect(completed.status).toBe(200)
    expect(completed.body).toMatchObject({ status: 'completed', completedSaleId: goodSale.saleId, readyQtyBase: 0 })
    expect(saleableOf(h, lotId)).toBe(8)
    expect((await request(h.app).patch(`/api/customer-requests/${linkedId}`).set(authHeaders(cashier)).send({ status: 'completed', saleId: goodSale.saleId })).status).toBe(409)
  })
})
