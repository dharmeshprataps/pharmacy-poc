import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'
import { DEMO, authHeaders, login, makeHarness, type TestHarness } from '../helpers/app'
import { addLot } from './ops-fixtures'
import {
  countRows,
  createOrderProduct,
  customerIdByName,
  lotIdByBatch,
  productBySku,
  stateQty,
  storeIdOf,
  userIdByUsername,
} from './staff-orders-fixtures'

vi.setConfig({ testTimeout: 120000, hookTimeout: 120000 })

let h: TestHarness
let owner: Awaited<ReturnType<typeof login>>
let pharmacist: Awaited<ReturnType<typeof login>>
let cashier: Awaited<ReturnType<typeof login>>
let stock: Awaited<ReturnType<typeof login>>
let accountant: Awaited<ReturnType<typeof login>>

beforeEach(async () => {
  h = makeHarness()
  owner = await login(h.app, ...DEMO.owner)
  pharmacist = await login(h.app, ...DEMO.pharmacist)
  cashier = await login(h.app, ...DEMO.cashier)
  stock = await login(h.app, ...DEMO.stock)
  accountant = await login(h.app, ...DEMO.accountant)
})

afterEach(() => {
  h.close()
})

type Session = Awaited<ReturnType<typeof login>>

const PARA = () => productBySku(h, 'DEMO-PARA-500').id
const VITC = () => productBySku(h, 'DEMO-VITC-500').id
const COLD_H1 = () => productBySku(h, 'DEMO-COLD-H1').id

function openShift(): { id: string } {
  return h.db.prepare("SELECT id FROM shifts WHERE store_id = ? AND status = 'open' ORDER BY opened_at DESC LIMIT 1").get(storeIdOf(h)) as { id: string }
}

function orderBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    idempotencyKey: `order-${Math.random().toString(36).slice(2, 10)}`,
    source: 'phone',
    customerName: 'Synthetic Caller',
    customerPhone: '9000000201',
    consentContact: false,
    fulfillmentType: 'pickup',
    lines: [{ productId: PARA(), unitCode: 'pack', qtyUnits: 1 }],
    ...overrides,
  }
}

async function postOrder(session: Session, body: Record<string, unknown>) {
  return request(h.app).post('/api/staff-orders').set(authHeaders(session)).send(body)
}

async function getOrder(orderId: string, session: Session = cashier) {
  return request(h.app).get(`/api/staff-orders/${orderId}`).set(authHeaders(session))
}

async function ready(orderId: string, body: Record<string, unknown> = {}, session: Session = cashier) {
  return request(h.app).post(`/api/staff-orders/${orderId}/ready`).set(authHeaders(session)).send(body)
}

async function complete(orderId: string, body: Record<string, unknown>, session: Session = cashier) {
  return request(h.app).post(`/api/staff-orders/${orderId}/complete`).set(authHeaders(session)).send(body)
}

async function createRx(opts: { productId: string; authorizedQtyBase: number; reference: string; verify?: boolean; patientName?: string }) {
  const capture = await request(h.app)
    .post('/api/prescriptions')
    .set(authHeaders(cashier))
    .send({
      patient: { name: opts.patientName ?? 'Synthetic Order Patient', age: 35, gender: 'F', phone: '9000000299', address: '1 Synthetic Lane' },
      prescriber: { name: 'Dr Order', regNo: 'REG-ORD-1', address: '2 Clinic Road' },
      rxDate: '2026-12-20',
      reference: opts.reference,
      lines: [{ productId: opts.productId, authorizedQtyBase: opts.authorizedQtyBase, prescribedText: 'Synthetic order Rx line' }],
    })
  expect(capture.status).toBe(200)
  if (opts.verify !== false) {
    const verify = await request(h.app).post(`/api/prescriptions/${capture.body.id}/verify`).set(authHeaders(pharmacist)).send({})
    expect(verify.status).toBe(200)
  }
  return { rxId: capture.body.id as string, lineId: capture.body.lines[0].id as string }
}

const AUDIT = (action: string, orderId?: string) =>
  orderId ? countRows(h, "SELECT COUNT(*) FROM audit_events WHERE action = ? AND entity_id = ?", action, orderId) : countRows(h, 'SELECT COUNT(*) FROM audit_events WHERE action = ?', action)

describe('CRM-04 staff order intake, consent, validation and RBAC', () => {
  it('captures phone / WhatsApp orders with caller consent, catalogue lines and lifecycle events; validates and enforces permissions', async () => {
    // Phone pickup order, walk-in caller (no saved customer).
    const first = await postOrder(cashier, orderBody({ idempotencyKey: 'intake-1' }))
    expect(first.status).toBe(200)
    expect(first.body).toMatchObject({
      orderNo: 'SO-0001',
      source: 'phone',
      status: 'waiting',
      customerId: null,
      customerName: 'Synthetic Caller',
      customerPhone: '9000000201',
      consentContact: false,
      fulfillmentType: 'pickup',
      deliveryAddress: null,
      prescriptionId: null,
      active: true,
      readyQtyBase: 0,
      fulfilledQtyBase: 0,
      remainingQtyBase: 10,
      allReady: false,
      allFulfilled: false,
      rxRequired: false,
      rxOk: true,
      depositPaise: 0,
      unappliedDepositPaise: 0,
      orderDate: '2026-12-22',
    })
    expect(first.body.lines).toHaveLength(1)
    expect(first.body.lines[0]).toMatchObject({
      lineNo: 1,
      productId: PARA(),
      productName: 'Demo Para 500',
      skuCode: 'DEMO-PARA-500',
      strength: '500 mg',
      unitCode: 'pack',
      unitLabel: 'Strip of 10 tablets',
      unitFactor: 10,
      schedule: 'otc',
      requiresPrescription: false,
      rxVerified: true,
      qtyUnits: 1,
      qtyBase: 10,
      readyQtyBase: 0,
      readyQtyUnits: 0,
      fulfilledQtyBase: 0,
      remainingQtyBase: 10,
      remainingQtyUnits: 1,
      availableSaleableBase: 220,
      saleLineId: null,
    })
    expect(first.body.events.map((e: { action: string }) => e.action)).toEqual(['created'])
    // Append-only history: order events cannot be updated or deleted at the DB level.
    expect(() => h.db.prepare("UPDATE staff_order_events SET note = 'tampered' WHERE order_id = ?").run(first.body.id)).toThrow(/append-only/)
    expect(() => h.db.prepare('DELETE FROM staff_order_events WHERE order_id = ?').run(first.body.id)).toThrow(/append-only/)
    expect(first.body.reservations).toEqual([])
    expect(first.body.sales).toEqual([])
    expect(first.body.deposits).toEqual([])
    expect(AUDIT('staff_order.created', first.body.id)).toBe(1)

    // Idempotent replay: same body → same order, no second row; different payload under the key → conflict.
    const replay = await postOrder(cashier, orderBody({ idempotencyKey: 'intake-1' }))
    expect(replay.body.id).toBe(first.body.id)
    expect(countRows(h, 'SELECT COUNT(*) FROM staff_orders')).toBe(1)
    const conflictKey = await postOrder(cashier, orderBody({ idempotencyKey: 'intake-1', customerName: 'Different Caller' }))
    expect(conflictKey.status).toBe(409)
    expect(conflictKey.body.error.code).toBe('IDEMPOTENCY_CONFLICT')
    expect(countRows(h, 'SELECT COUNT(*) FROM staff_orders')).toBe(1)

    // Messaging orders require recorded consent; phone orders may record consent=false.
    const waNoConsent = await postOrder(cashier, orderBody({ idempotencyKey: 'intake-wa-no', source: 'whatsapp', consentContact: false }))
    expect(waNoConsent.status).toBe(400)
    expect(waNoConsent.body.error.code).toBe('CONSENT_REQUIRED')
    expect(countRows(h, 'SELECT COUNT(*) FROM staff_orders')).toBe(1)
    const wa = await postOrder(cashier, orderBody({
      idempotencyKey: 'intake-wa',
      source: 'whatsapp',
      customerName: 'WhatsApp Caller',
      customerPhone: '9000000202',
      consentContact: true,
      consentNote: 'Caller confirmed message consent on the call',
      lines: [{ productId: VITC(), qtyUnits: 2 }],
    }))
    expect(wa.status).toBe(200)
    expect(wa.body).toMatchObject({ orderNo: 'SO-0002', source: 'whatsapp', consentContact: true, consentNote: 'Caller confirmed message consent on the call' })
    expect(wa.body.lines[0]).toMatchObject({ productId: VITC(), unitCode: 'pack', qtyUnits: 2, qtyBase: 20, remainingQtyBase: 20 })

    // Delivery needs an address; address + window are captured and shown.
    const noAddress = await postOrder(cashier, orderBody({ idempotencyKey: 'intake-del-no', fulfillmentType: 'delivery', customerPhone: '9000000203' }))
    expect(noAddress.status).toBe(400)
    expect(noAddress.body.error.code).toBe('DELIVERY_ADDRESS_REQUIRED')
    const delivery = await postOrder(cashier, orderBody({
      idempotencyKey: 'intake-del',
      fulfillmentType: 'delivery',
      customerName: 'Delivery Caller',
      customerPhone: '9000000203',
      deliveryAddress: '12 Synthetic Residency, Pune',
      deliveryWindow: 'Tomorrow 5–7 pm',
      source: 'sms',
      consentContact: true,
    }))
    expect(delivery.status).toBe(200)
    expect(delivery.body).toMatchObject({ orderNo: 'SO-0003', fulfillmentType: 'delivery', deliveryAddress: '12 Synthetic Residency, Pune', deliveryWindow: 'Tomorrow 5–7 pm', source: 'sms' })

    // Saved customer link supplies name/phone and is snapshotted on the order.
    const savedCustomer = customerIdByName(h, 'Demo Customer')
    const linked = await postOrder(owner, {
      idempotencyKey: 'intake-customer',
      source: 'phone',
      customerId: savedCustomer,
      consentContact: false,
      fulfillmentType: 'pickup',
      lines: [{ productId: PARA(), unitCode: 'pack', qtyUnits: 1 }],
    })
    expect(linked.status).toBe(200)
    expect(linked.body.customerId).toBe(savedCustomer)
    expect(linked.body.customerName).toBe('Demo Customer')
    expect(linked.body.customerPhone).toBeTruthy()
    expect(linked.body.orderNo).toBe('SO-0004')

    // Validation: caller name/phone, duplicate product lines, unknown product/unit, active product, rules.
    expect((await postOrder(cashier, orderBody({ idempotencyKey: 'bad-name', customerName: '', customerPhone: '9000000204' }))).status).toBe(400)
    const badPhone = await postOrder(cashier, orderBody({ idempotencyKey: 'bad-phone', customerPhone: 'abc' }))
    expect(badPhone.status).toBe(400)
    expect(badPhone.body.error.code).toBe('INVALID_PHONE')
    const duplicateLine = await postOrder(cashier, orderBody({
      idempotencyKey: 'dup-line',
      customerPhone: '9000000205',
      lines: [{ productId: PARA(), unitCode: 'pack', qtyUnits: 1 }, { productId: PARA(), unitCode: 'pack', qtyUnits: 2 }],
    }))
    expect(duplicateLine.status).toBe(400)
    expect(duplicateLine.body.error.code).toBe('DUPLICATE_ORDER_LINE')
    const unknownProduct = await postOrder(cashier, orderBody({ idempotencyKey: 'no-product', customerPhone: '9000000206', lines: [{ productId: 'no-such-product', qtyUnits: 1 }] }))
    expect(unknownProduct.status).toBe(404)
    const unknownUnit = await postOrder(cashier, orderBody({ idempotencyKey: 'bad-unit', customerPhone: '9000000207', lines: [{ productId: PARA(), unitCode: 'box', qtyUnits: 1 }] }))
    expect(unknownUnit.status).toBe(409)
    expect(unknownUnit.body.error.code).toBe('UNKNOWN_UNIT')
    // Schedule X and unverified classification are hard-blocked at intake, like a sale.
    const xOrder = await postOrder(cashier, orderBody({ idempotencyKey: 'order-x', customerPhone: '9000000208', lines: [{ productId: productBySku(h, 'DEMO-CTRL-X').id, unitCode: 'pack', qtyUnits: 1 }] }))
    expect(xOrder.status).toBe(409)
    expect(xOrder.body.error.code).toBe('PRODUCT_BLOCKED')
    expect(xOrder.body.error.details).toMatchObject({ schedule: 'x', reason: 'SCHEDULE_X_UNSUPPORTED' })
    const unverifiedOrder = await postOrder(cashier, orderBody({ idempotencyKey: 'order-uv', customerPhone: '9000000209', lines: [{ productId: productBySku(h, 'DEMO-UNVERIFIED').id, unitCode: 'pack', qtyUnits: 1 }] }))
    expect(unverifiedOrder.status).toBe(409)
    expect(unverifiedOrder.body.error.code).toBe('CLASSIFICATION_UNVERIFIED')
    const notVerified = createOrderProduct(h, { sku: 'TEST-ORDER-NOTVERIFIED', classificationVerified: false, lotQtyBase: 20 })
    expect((await postOrder(cashier, orderBody({ idempotencyKey: 'order-nv', customerPhone: '9000000210', lines: [{ productId: notVerified.productId, unitCode: 'pack', qtyUnits: 1 }] }))).body.error.code).toBe('CLASSIFICATION_UNVERIFIED')
    // Non-splittable products can only be ordered in whole packs; a non-sellable loose unit is rejected.
    const nonSplit = createOrderProduct(h, { sku: 'TEST-ORDER-NONSPLIT', splittable: false, lotQtyBase: 20 })
    const looseSplit = await postOrder(cashier, orderBody({ idempotencyKey: 'order-split', customerPhone: '9000000211', lines: [{ productId: nonSplit.productId, unitCode: 'tablet', qtyUnits: 1 }] }))
    expect(looseSplit.status).toBe(409)
    expect(looseSplit.body.error.code).toBe('UNIT_NOT_SELLABLE')
    const packOnly = createOrderProduct(h, { sku: 'TEST-ORDER-PACKONLY', looseSellable: false, lotQtyBase: 20 })
    expect((await postOrder(cashier, orderBody({ idempotencyKey: 'order-packonly', customerPhone: '9000000212', lines: [{ productId: packOnly.productId, unitCode: 'tablet', qtyUnits: 1 }] }))).body.error.code).toBe('UNIT_NOT_SELLABLE')
    // Archived product cannot be ordered.
    h.db.prepare("UPDATE products SET status = 'archived' WHERE id = ?").run(VITC())
    const archived = await postOrder(cashier, orderBody({ idempotencyKey: 'order-archived', customerPhone: '9000000213', lines: [{ productId: VITC(), qtyUnits: 1 }] }))
    expect(archived.status).toBe(409)
    expect(archived.body.error.code).toBe('PRODUCT_ARCHIVED')
    h.db.prepare("UPDATE products SET status = 'active' WHERE id = ?").run(VITC())

    // RBAC: order.manage (owner/pharmacist/cashier) creates; stock clerk and accountant get 403; anonymous 401.
    const phOrder = await postOrder(pharmacist, orderBody({ idempotencyKey: 'ph-order', customerPhone: '9000000214' }))
    expect(phOrder.status).toBe(200)
    const ownOrder = await postOrder(owner, orderBody({ idempotencyKey: 'owner-order', customerPhone: '9000000215' }))
    expect(ownOrder.status).toBe(200)
    for (const session of [stock, accountant]) {
      const denied = await postOrder(session, orderBody({ idempotencyKey: `denied-${Math.random()}`, customerPhone: '9000000216' }))
      expect(denied.status).toBe(403)
      expect(denied.body.error.code).toBe('FORBIDDEN')
    }
    expect((await request(h.app).post('/api/staff-orders').send(orderBody({ customerPhone: '9000000217' }))).status).toBe(401)

    // Viewing needs customer.read (or order.manage): every operational/finance role can list, anonymous cannot.
    for (const session of [cashier, pharmacist, owner, stock, accountant]) {
      const list = await request(h.app).get('/api/staff-orders').set(authHeaders(session))
      expect(list.status, 'list access').toBe(200)
      expect((await getOrder(first.body.id, session)).status).toBe(200)
    }
    expect((await request(h.app).get('/api/staff-orders')).status).toBe(401)
    expect((await request(h.app).get('/api/staff-orders/not-an-order').set(authHeaders(cashier))).status).toBe(404)

    // List filters, search, pagination and validation.
    const all = await request(h.app).get('/api/staff-orders?limit=200').set(authHeaders(cashier))
    expect(all.body.total).toBe(6) // SO-0001..0004 + pharmacist + owner orders
    expect(all.body.items[0].orderNo).toBe('SO-0006')
    expect((await request(h.app).get('/api/staff-orders?status=waiting').set(authHeaders(cashier))).body.total).toBe(6)
    const waList = await request(h.app).get('/api/staff-orders?source=whatsapp').set(authHeaders(cashier))
    expect(waList.body.items.map((o: { orderNo: string }) => o.orderNo)).toEqual(['SO-0002'])
    expect((await request(h.app).get('/api/staff-orders?fulfillmentType=delivery').set(authHeaders(cashier))).body.items.map((o: { orderNo: string }) => o.orderNo)).toEqual(['SO-0003'])
    expect((await request(h.app).get(`/api/staff-orders?customerId=${savedCustomer}`).set(authHeaders(cashier))).body.items.map((o: { orderNo: string }) => o.orderNo)).toEqual(['SO-0004'])
    expect((await request(h.app).get('/api/staff-orders?q=SO-0002').set(authHeaders(cashier))).body.total).toBe(1)
    expect((await request(h.app).get('/api/staff-orders?q=WhatsApp').set(authHeaders(cashier))).body.total).toBe(1)
    expect((await request(h.app).get('/api/staff-orders?q=9000000203').set(authHeaders(cashier))).body.total).toBe(1)
    expect((await request(h.app).get('/api/staff-orders?active=1').set(authHeaders(cashier))).body.total).toBe(6)
    expect((await request(h.app).get('/api/staff-orders?from=2026-12-23').set(authHeaders(cashier))).body.total).toBe(0)
    expect((await request(h.app).get('/api/staff-orders?from=bad').set(authHeaders(cashier))).status).toBe(400)
    expect((await request(h.app).get('/api/staff-orders?status=bogus').set(authHeaders(cashier))).status).toBe(400)
    expect((await request(h.app).get('/api/staff-orders?source=pigeon').set(authHeaders(cashier))).status).toBe(400)
    const page = await request(h.app).get('/api/staff-orders?limit=3&offset=2').set(authHeaders(cashier))
    expect(page.body).toMatchObject({ total: 6, limit: 3, offset: 2 })
    expect(page.body.items).toHaveLength(3)

    // PATCH edits metadata and (only while waiting) replaces lines; closed orders are immutable.
    const patched = await request(h.app)
      .patch(`/api/staff-orders/${first.body.id}`)
      .set(authHeaders(cashier))
      .send({ notes: 'Caller will collect after 6 pm', deliveryWindow: 'Evening', customerName: 'Synthetic Caller Updated' })
    expect(patched.status).toBe(200)
    expect(patched.body).toMatchObject({ notes: 'Caller will collect after 6 pm', deliveryWindow: 'Evening', customerName: 'Synthetic Caller Updated' })
    const linesPatched = await request(h.app)
      .patch(`/api/staff-orders/${first.body.id}`)
      .set(authHeaders(cashier))
      .send({ lines: [{ productId: PARA(), unitCode: 'pack', qtyUnits: 2 }, { productId: VITC(), unitCode: 'pack', qtyUnits: 1 }] })
    expect(linesPatched.status).toBe(200)
    expect(linesPatched.body.lines.map((l: { productId: string; qtyUnits: number; remainingQtyBase: number }) => [l.productId, l.qtyUnits, l.remainingQtyBase])).toEqual([
      [PARA(), 2, 20],
      [VITC(), 1, 10],
    ])
    expect(linesPatched.body.remainingQtyBase).toBe(30)
    // A product line change that could breach the Rx/classification rules is validated again.
    expect((await request(h.app).patch(`/api/staff-orders/${first.body.id}`).set(authHeaders(cashier)).send({ lines: [{ productId: productBySku(h, 'DEMO-CTRL-X').id, unitCode: 'pack', qtyUnits: 1 }] })).body.error.code).toBe('PRODUCT_BLOCKED')
    // Changing to delivery requires an address; messaging source requires consent.
    expect((await request(h.app).patch(`/api/staff-orders/${first.body.id}`).set(authHeaders(cashier)).send({ fulfillmentType: 'delivery', deliveryAddress: null })).body.error.code).toBe('DELIVERY_ADDRESS_REQUIRED')
    expect((await request(h.app).patch(`/api/staff-orders/${first.body.id}`).set(authHeaders(cashier)).send({ source: 'sms' })).body.error.code).toBe('CONSENT_REQUIRED')
    expect((await postOrder(stock, orderBody({ idempotencyKey: 'stock-order' }))).status).toBe(403)
    expect((await request(h.app).patch(`/api/staff-orders/${first.body.id}`).set(authHeaders(stock)).send({ notes: 'nope' })).status).toBe(403)
    expect((await request(h.app).patch(`/api/staff-orders/${first.body.id}`).set(authHeaders(accountant)).send({ notes: 'nope' })).status).toBe(403)
  })
})

describe('CRM-04 pickup lifecycle with mixed availability and later fulfilment', () => {
  it('holds ready lines only, bills partial ready units, then fulfils the later line with a second invoice and completes', async () => {
    const paraId = PARA()
    const paraLot = lotIdByBatch(h, 'DP500-A')
    const later = createOrderProduct(h, { sku: 'TEST-ORDER-LATER', name: 'Test Order Later', packSize: 10, mrpPaise: 5000, costPaisePerBase: 300, lotQtyBase: 0 })

    const created = await postOrder(cashier, orderBody({
      idempotencyKey: 'mixed-order',
      customerName: 'Mixed Availability Caller',
      customerPhone: '9000000220',
      lines: [{ productId: paraId, unitCode: 'pack', qtyUnits: 1 }, { productId: later.productId, unitCode: 'pack', qtyUnits: 1 }],
    }))
    expect(created.status).toBe(200)
    const orderId = created.body.id as string
    expect(created.body).toMatchObject({ orderNo: 'SO-0001', status: 'waiting', remainingQtyBase: 20 })

    // Mark ready (auto): only the available line can be held; the other stays waiting → partially_ready.
    const partial = await ready(orderId)
    expect(partial.status).toBe(200)
    expect(partial.body).toMatchObject({ status: 'partially_ready', readyQtyBase: 10, remainingQtyBase: 20, allReady: false })
    expect(partial.body.lines.map((l: { productId: string; readyQtyBase: number; readyQtyUnits: number; availableSaleableBase: number }) => [l.productId, l.readyQtyBase, l.readyQtyUnits, l.availableSaleableBase])).toEqual([
      [paraId, 10, 1, 210],
      [later.productId, 0, 0, 0],
    ])
    expect(partial.body.reservations).toHaveLength(1)
    expect(partial.body.reservations[0]).toMatchObject({ productId: paraId, lotId: paraLot, qtyBase: 10, status: 'active' })
    expect(stateQty(h, paraLot, 'reserved')).toBe(10)
    expect(stateQty(h, paraLot, 'saleable')).toBe(110)
    expect(partial.body.events.map((e: { action: string }) => e.action)).toEqual(['created', 'ready_updated'])

    // Manual readiness cannot exceed the requested quantity and an impossible hold rolls back cleanly.
    const overReady = await ready(orderId, { lines: [{ lineId: partial.body.lines[1].id, readyUnits: 2 }] })
    expect(overReady.status).toBe(400)
    expect(overReady.body.error.code).toBe('READY_QTY_EXCEEDS_REQUEST')
    const impossible = await ready(orderId, { lines: [{ lineId: partial.body.lines[1].id, readyUnits: 1 }] })
    expect(impossible.status).toBe(409)
    expect(impossible.body.error.code).toBe('INSUFFICIENT_STOCK')
    expect(stateQty(h, paraLot, 'reserved')).toBe(10) // unchanged: the attempted change rolled back

    // Complete (default items = ready units): bills only the ready 1 pack of Para at its FEFO lot MRP (₹30).
    const firstBill = await complete(orderId, {
      idempotencyKey: 'mixed-complete-1',
      sale: { tenders: [{ mode: 'cash', amountPaise: 3000 }] },
    })
    expect(firstBill.status).toBe(200)
    expect(firstBill.body).toMatchObject({
      status: 'partially_ready',
      readyQtyBase: 0,
      fulfilledQtyBase: 10,
      remainingQtyBase: 10,
      allReady: false,
      allFulfilled: false,
      saleId: firstBill.body.lastSale.id,
    })
    expect(firstBill.body.lastSale).toMatchObject({ invoiceNo: 'DEMO0001', totalPaise: 3000, status: 'posted', tendersTotalPaise: 3000, depositAppliedPaise: 0 })
    expect(firstBill.body.sales).toHaveLength(1)
    expect(firstBill.body.sales[0]).toMatchObject({ saleId: firstBill.body.lastSale.id, invoiceNo: 'DEMO0001', totalPaise: 3000, status: 'posted' })
    expect(firstBill.body.lines[0]).toMatchObject({ productId: paraId, fulfilledQtyBase: 10, remainingQtyBase: 0, readyQtyBase: 0 })
    expect(firstBill.body.lines[0].saleLineId).toBeTruthy()
    expect(firstBill.body.lines[1]).toMatchObject({ productId: later.productId, fulfilledQtyBase: 0, remainingQtyBase: 10, readyQtyBase: 0 })
    // The sale consumed the order's hold: reserved 0, saleable back to 110 (120 − 10 sold), not double-deducted.
    expect(stateQty(h, paraLot, 'reserved')).toBe(0)
    expect(stateQty(h, paraLot, 'saleable')).toBe(110)
    expect(firstBill.body.reservations.every((r: { status: string }) => r.status === 'consumed')).toBe(true)
    expect(AUDIT('staff_order.sale_linked', orderId)).toBe(1)
    const sale1 = await request(h.app).get(`/api/sales/${firstBill.body.lastSale.id}`).set(authHeaders(cashier))
    expect(sale1.status).toBe(200)
    expect(sale1.body.sale).toMatchObject({ invoice_no: 'DEMO0001', customer_id: null, total_paise: 3000, gross_paise: 3000, taxable_paise: 2679, cgst_paise: 161, sgst_paise: 160 })
    expect(sale1.body.sale.customerSnapshot).toMatchObject({ name: 'Mixed Availability Caller', phone: '9000000220' })
    expect(sale1.body.lines[0]).toMatchObject({ qty_units: 1, qty_base: 10, unit_code: 'pack', gross_paise: 3000 })
    expect(sale1.body.sale.notes).toContain('Staff order SO-0001')

    // Later stock arrives; mark ready → the remaining line is held and the order becomes ready.
    addLot(h, { productId: later.productId, expiryDate: '2027-09-30', qtyBase: 10, costPaisePerBase: 300, mrpPaise: 5000, batchNo: 'LATER-A' })
    const restocked = await ready(orderId)
    expect(restocked.status).toBe(200)
    expect(restocked.body).toMatchObject({ status: 'ready', readyQtyBase: 10, fulfilledQtyBase: 10, remainingQtyBase: 10, allReady: true })
    expect(restocked.body.readyAt).toBeTruthy()
    expect(restocked.body.lines[1]).toMatchObject({ readyQtyBase: 10, readyQtyUnits: 1, availableSaleableBase: 0 })

    // Second bill (default ready items = the later product); completes the order and links a second invoice.
    const secondBill = await complete(orderId, { idempotencyKey: 'mixed-complete-2', sale: { tenders: [{ mode: 'cash', amountPaise: 5000 }] } })
    expect(secondBill.status).toBe(200)
    expect(secondBill.body).toMatchObject({ status: 'completed', readyQtyBase: 0, fulfilledQtyBase: 20, remainingQtyBase: 0, allReady: true, allFulfilled: true })
    expect(secondBill.body.completedAt).toBeTruthy()
    expect(secondBill.body.sales).toHaveLength(2)
    expect(secondBill.body.lastSale).toMatchObject({ invoiceNo: 'DEMO0002', totalPaise: 5000, status: 'posted' })
    expect(secondBill.body.saleId).toBe(secondBill.body.lastSale.id)
    expect(secondBill.body.lines[1]).toMatchObject({ fulfilledQtyBase: 10, remainingQtyBase: 0, readyQtyBase: 0 })
    expect(secondBill.body.lines[1].saleLineId).toBeTruthy()
    expect(stateQty(h, paraLot, 'saleable')).toBe(110)
    expect(secondBill.body.events.map((e: { action: string }) => e.action)).toContain('completed')
    expect(AUDIT('staff_order.completed', orderId)).toBe(1)
    // Invoice history/link tables reconcile: two linked posted sales totalling 8000.
    expect(countRows(h, 'SELECT COUNT(*) FROM staff_order_sales WHERE order_id = ?', orderId)).toBe(2)
    expect(countRows(h, 'SELECT COALESCE(SUM(total_paise), 0) FROM sales WHERE id IN (SELECT sale_id FROM staff_order_sales WHERE order_id = ?)', orderId)).toBe(8000)

    // Idempotent replay of the second completion returns the same body and adds nothing.
    const replay = await complete(orderId, { idempotencyKey: 'mixed-complete-2', sale: { tenders: [{ mode: 'cash', amountPaise: 5000 }] } })
    expect(replay.status).toBe(200)
    expect(replay.body.saleId).toBe(secondBill.body.saleId)
    expect(countRows(h, 'SELECT COUNT(*) FROM staff_order_sales WHERE order_id = ?', orderId)).toBe(2)
    expect(countRows(h, 'SELECT COUNT(*) FROM sales')).toBe(2)
    // A new key on a completed order is rejected; linking an already-linked sale is a duplicate read.
    const again = await complete(orderId, { idempotencyKey: 'mixed-complete-3', sale: { tenders: [{ mode: 'cash', amountPaise: 5000 }] } })
    expect(again.status).toBe(409)
    expect(again.body.error.code).toBe('ORDER_COMPLETED')
    const duplicateLink = await complete(orderId, { idempotencyKey: 'mixed-link-dup', saleId: secondBill.body.lastSale.id })
    expect(duplicateLink.status).toBe(200)
    expect(duplicateLink.body.duplicate).toBe(true)
    // Cancel after completion is refused.
    expect((await request(h.app).post(`/api/staff-orders/${orderId}/cancel`).set(authHeaders(cashier)).send({ reason: 'too late' })).body.error.code).toBe('ORDER_COMPLETED')

    // Nothing ready to bill → ORDER_NOT_READY with no side effects.
    const later2 = createOrderProduct(h, { sku: 'TEST-ORDER-LATER-2', name: 'Test Order Later Two', packSize: 10, mrpPaise: 2000, lotQtyBase: 0 })
    const emptyOrder = await postOrder(cashier, orderBody({ idempotencyKey: 'nothing-ready-order', customerPhone: '9000000221', lines: [{ productId: later2.productId, unitCode: 'pack', qtyUnits: 1 }] }))
    expect(emptyOrder.status).toBe(200)
    const nothing = await complete(emptyOrder.body.id, { idempotencyKey: 'nothing-ready', sale: { tenders: [{ mode: 'cash', amountPaise: 2000 }] } })
    expect(nothing.status).toBe(409)
    expect(nothing.body.error.code).toBe('ORDER_NOT_READY')
    expect(countRows(h, 'SELECT COUNT(*) FROM sales')).toBe(2)
  })
})

describe('CRM-04 cancellation and delivery dispatch lifecycle', () => {
  it('releases only the cancelled order\'s reservations, preserves history and guards dispatch/cancel states', async () => {
    const paraId = PARA()
    const vitcId = VITC()
    const paraLot = lotIdByBatch(h, 'DP500-A')
    const vitcLot = lotIdByBatch(h, 'VC-A')

    const a = await postOrder(cashier, orderBody({
      idempotencyKey: 'cancel-a',
      customerName: 'Cancel Caller A',
      customerPhone: '9000000230',
      lines: [{ productId: paraId, unitCode: 'pack', qtyUnits: 1 }, { productId: vitcId, unitCode: 'pack', qtyUnits: 1 }, { productId: COLD_H1(), unitCode: 'pack', qtyUnits: 1 }],
    }))
    expect(a.status).toBe(200)
    // Keep order A simple (OTC lines only): replace lines to drop the restricted H1 item before holding.
    const simplified = await request(h.app)
      .patch(`/api/staff-orders/${a.body.id}`)
      .set(authHeaders(cashier))
      .send({ lines: [{ productId: paraId, unitCode: 'pack', qtyUnits: 1 }, { productId: vitcId, unitCode: 'pack', qtyUnits: 1 }] })
    expect(simplified.status).toBe(200)
    const b = await postOrder(cashier, orderBody({ idempotencyKey: 'cancel-b', customerName: 'Cancel Caller B', customerPhone: '9000000231', lines: [{ productId: paraId, unitCode: 'pack', qtyUnits: 1 }] }))
    expect(b.status).toBe(200)

    expect((await ready(a.body.id)).body.status).toBe('ready')
    expect((await ready(b.body.id)).body.status).toBe('ready')
    expect(stateQty(h, paraLot, 'reserved')).toBe(20)
    expect(stateQty(h, vitcLot, 'reserved')).toBe(10)
    expect(stateQty(h, paraLot, 'saleable')).toBe(100)
    expect(stateQty(h, vitcLot, 'saleable')).toBe(140)

    // Cancel A: only A's holds (Para + Vitamin C) are released; B's Para hold stays.
    const cancelled = await request(h.app).post(`/api/staff-orders/${a.body.id}/cancel`).set(authHeaders(cashier)).send({ reason: 'Caller changed their mind' })
    expect(cancelled.status).toBe(200)
    expect(cancelled.body).toMatchObject({ status: 'cancelled', readyQtyBase: 0, cancelReason: 'Caller changed their mind', active: false })
    expect(cancelled.body.cancelledAt).toBeTruthy()
    expect(cancelled.body.cancelledBy).toBe(userIdByUsername(h, 'cashier'))
    expect(cancelled.body.lines.every((l: { readyQtyBase: number }) => l.readyQtyBase === 0)).toBe(true)
    expect(cancelled.body.reservations.filter((r: { status: string }) => r.status === 'active')).toEqual([])
    expect(stateQty(h, paraLot, 'reserved')).toBe(10) // B's hold only
    expect(stateQty(h, paraLot, 'saleable')).toBe(110) // 120 − 10 still held by B
    expect(stateQty(h, vitcLot, 'reserved')).toBe(0)
    expect(stateQty(h, vitcLot, 'saleable')).toBe(150)
    // The cancelled order and its lines/events/audit remain for history (no hard delete).
    expect((await getOrder(a.body.id)).status).toBe(200)
    expect(countRows(h, 'SELECT COUNT(*) FROM staff_order_lines WHERE order_id = ?', a.body.id)).toBe(2)
    expect(cancelled.body.events.map((e: { action: string }) => e.action)).toContain('cancelled')
    const cancelEvent = cancelled.body.events.find((e: { action: string }) => e.action === 'cancelled')
    expect(cancelEvent.metadata).toMatchObject({ releasedQtyBase: 20, releasedByProduct: expect.arrayContaining([{ productId: paraId, qtyBase: 10 }, { productId: vitcId, qtyBase: 10 }]) })
    expect(AUDIT('staff_order.cancelled', a.body.id)).toBe(1)
    const cancelAudit = h.db.prepare("SELECT * FROM audit_events WHERE action = 'staff_order.cancelled' AND entity_id = ?").get(a.body.id) as Record<string, any>
    expect(cancelAudit.reason).toBe('Caller changed their mind')
    expect(JSON.parse(cancelAudit.before_json)).toMatchObject({ status: 'ready' })
    // B is untouched and still ready.
    expect((await getOrder(b.body.id)).body).toMatchObject({ status: 'ready', readyQtyBase: 10 })
    // Cancel is idempotent: replay adds no event/audit and no further stock movement.
    const movesBefore = countRows(h, 'SELECT COUNT(*) FROM stock_movements')
    const cancelAgain = await request(h.app).post(`/api/staff-orders/${a.body.id}/cancel`).set(authHeaders(cashier)).send({})
    expect(cancelAgain.status).toBe(200)
    expect(cancelAgain.body.status).toBe('cancelled')
    expect(countRows(h, 'SELECT COUNT(*) FROM stock_movements')).toBe(movesBefore)
    expect(AUDIT('staff_order.cancelled', a.body.id)).toBe(1)
    // Readiness/complete after cancellation are rejected.
    expect((await ready(a.body.id)).status).toBe(409)
    expect((await complete(a.body.id, { idempotencyKey: 'cancel-complete', sale: { tenders: [{ mode: 'cash', amountPaise: 3000 }] } })).body.error.code).toBe('ORDER_CANCELLED')

    // Pickup orders cannot be dispatched; delivery orders need full readiness first.
    expect((await request(h.app).post(`/api/staff-orders/${b.body.id}/dispatch`).set(authHeaders(cashier)).send({})).body.error.code).toBe('DISPATCH_NOT_ALLOWED')
    const delivery = await postOrder(cashier, orderBody({
      idempotencyKey: 'delivery-dispatch',
      fulfillmentType: 'delivery',
      customerName: 'Delivery Caller',
      customerPhone: '9000000232',
      deliveryAddress: '5 Synthetic Avenue',
      deliveryWindow: 'Today 6–8 pm',
      lines: [{ productId: paraId, unitCode: 'pack', qtyUnits: 1 }, { productId: VITC(), unitCode: 'pack', qtyUnits: 1 }],
    }))
    expect(delivery.status).toBe(200)
    const tooEarly = await request(h.app).post(`/api/staff-orders/${delivery.body.id}/dispatch`).set(authHeaders(cashier)).send({})
    expect(tooEarly.status).toBe(409)
    expect(tooEarly.body.error.code).toBe('ORDER_NOT_READY')
    // Reserve only one line manually → partially_ready, still not dispatchable.
    const oneLine = await ready(delivery.body.id, { lines: [{ lineId: delivery.body.lines[0].id, readyUnits: 1 }] })
    expect(oneLine.body.status).toBe('partially_ready')
    expect((await request(h.app).post(`/api/staff-orders/${delivery.body.id}/dispatch`).set(authHeaders(cashier)).send({})).body.error.code).toBe('ORDER_NOT_READY')
    expect((await ready(delivery.body.id)).body.status).toBe('ready')
    const dispatched = await request(h.app).post(`/api/staff-orders/${delivery.body.id}/dispatch`).set(authHeaders(cashier)).send({ note: 'Handed to synthetic courier' })
    expect(dispatched.status).toBe(200)
    expect(dispatched.body).toMatchObject({ status: 'dispatched', active: true })
    expect(dispatched.body.dispatchedAt).toBeTruthy()
    // Dispatch is idempotent and keeps the holds reserved until the sale.
    const reDispatch = await request(h.app).post(`/api/staff-orders/${delivery.body.id}/dispatch`).set(authHeaders(cashier)).send({})
    expect(reDispatch.status).toBe(200)
    expect(reDispatch.body.dispatchedAt).toBe(dispatched.body.dispatchedAt)
    expect(stateQty(h, paraLot, 'reserved')).toBe(20) // B's 10 + delivery order's 10
    // Dispatched orders cannot be cancelled or re-readied; they are completed by billing.
    expect((await request(h.app).post(`/api/staff-orders/${delivery.body.id}/cancel`).set(authHeaders(cashier)).send({ reason: 'out for delivery' })).body.error.code).toBe('ORDER_DISPATCHED')
    expect((await ready(delivery.body.id)).body.error.code).toBe('ORDER_DISPATCHED')
    const delivered = await complete(delivery.body.id, { idempotencyKey: 'delivery-complete', sale: { tenders: [{ mode: 'cash', amountPaise: 7200 }] } })
    expect(delivered.status).toBe(200)
    expect(delivered.body.status).toBe('completed')
    expect(delivered.body.lastSale).toMatchObject({ totalPaise: 7200, status: 'posted' })
    expect(stateQty(h, paraLot, 'reserved')).toBe(10) // only B's hold remains
    expect(stateQty(h, vitcLot, 'reserved')).toBe(0)
  })
})

describe('CRM-04 prescription gate before fulfilment (RX-02 / RX-04)', () => {
  it('holds a restricted H1 line but blocks dispatch and billing until a verified prescription covers it; then bills with the H1 register', async () => {
    const h1 = COLD_H1()
    const h1Lot = lotIdByBatch(h, 'CC-H1-A')
    const order = await postOrder(cashier, orderBody({
      idempotencyKey: 'rx-order',
      customerName: 'Restricted Caller',
      customerPhone: '9000000240',
      fulfillmentType: 'delivery',
      deliveryAddress: '9 Synthetic Street',
      lines: [{ productId: h1, unitCode: 'pack', qtyUnits: 1 }],
    }))
    expect(order.status).toBe(200)
    expect(order.body).toMatchObject({ rxRequired: true, rxOk: false, prescriptionId: null })
    expect(order.body.rxGate).toMatchObject({ required: true, ok: false, code: 'RX_REQUIRED' })
    expect(order.body.lines[0]).toMatchObject({ schedule: 'h1', requiresPrescription: true, rxVerified: false })

    // Stock can be picked/held, but fulfilment is gated on the prescription.
    const held = await ready(order.body.id)
    expect(held.status).toBe(200)
    expect(held.body).toMatchObject({ status: 'ready', rxRequired: true, rxOk: false })
    expect(stateQty(h, h1Lot, 'reserved')).toBe(10)
    expect(stateQty(h, h1Lot, 'saleable')).toBe(40)

    const noRxDispatch = await request(h.app).post(`/api/staff-orders/${order.body.id}/dispatch`).set(authHeaders(cashier)).send({})
    expect(noRxDispatch.status).toBe(409)
    expect(noRxDispatch.body.error.code).toBe('RX_REQUIRED')
    const noRxBill = await complete(order.body.id, { idempotencyKey: 'rx-bill-none', sale: { tenders: [{ mode: 'cash', amountPaise: 6500 }] } })
    expect(noRxBill.status).toBe(409)
    expect(noRxBill.body.error.code).toBe('RX_REQUIRED')
    expect(countRows(h, 'SELECT COUNT(*) FROM sales')).toBe(0)
    expect(stateQty(h, h1Lot, 'reserved')).toBe(10) // hold preserved after the rejected attempts

    // Captured-but-unverified prescription: order can link it, Rx gate still blocks.
    const rx = await createRx({ productId: h1, authorizedQtyBase: 10, reference: 'RX-CRM04-1', verify: false, patientName: 'Synthetic H1 Patient' })
    const linked = await request(h.app).patch(`/api/staff-orders/${order.body.id}`).set(authHeaders(cashier)).send({ prescriptionId: rx.rxId })
    expect(linked.status).toBe(200)
    expect(linked.body).toMatchObject({ prescriptionId: rx.rxId, rxRequired: true, rxOk: false })
    expect(linked.body.rxGate).toMatchObject({ required: true, ok: false, code: 'RX_VERIFICATION_REQUIRED' })
    expect(linked.body.lines[0].rxVerified).toBe(false)
    expect((await request(h.app).post(`/api/staff-orders/${order.body.id}/dispatch`).set(authHeaders(cashier)).send({})).body.error.code).toBe('RX_VERIFICATION_REQUIRED')
    const unverifiedBill = await complete(order.body.id, { idempotencyKey: 'rx-bill-unverified', sale: { tenders: [{ mode: 'cash', amountPaise: 6500 }] } })
    expect(unverifiedBill.status).toBe(409)
    expect(unverifiedBill.body.error.code).toBe('RX_VERIFICATION_REQUIRED')
    expect(countRows(h, 'SELECT COUNT(*) FROM sales')).toBe(0)

    // Pharmacist verifies the prescription: the gate opens and the order can be dispatched and billed.
    expect((await request(h.app).post(`/api/prescriptions/${rx.rxId}/verify`).set(authHeaders(pharmacist)).send({})).status).toBe(200)
    const afterVerify = await getOrder(order.body.id)
    expect(afterVerify.body).toMatchObject({ rxRequired: true, rxOk: true })
    expect(afterVerify.body.rxGate).toMatchObject({ required: true, ok: true, code: null })
    expect(afterVerify.body.lines[0].rxVerified).toBe(true)
    const dispatched = await request(h.app).post(`/api/staff-orders/${order.body.id}/dispatch`).set(authHeaders(cashier)).send({ note: 'Rx verified — courier' })
    expect(dispatched.status).toBe(200)
    expect(dispatched.body.status).toBe('dispatched')

    const billed = await complete(order.body.id, { idempotencyKey: 'rx-bill-ok', sale: { tenders: [{ mode: 'cash', amountPaise: 6500 }] } })
    expect(billed.status).toBe(200)
    expect(billed.body.status).toBe('completed')
    expect(billed.body.lastSale).toMatchObject({ invoiceNo: 'DEMO0001', totalPaise: 6500, status: 'posted' })
    // The sale consumed the order hold and attached the verified prescription line; H1 register has exactly one row.
    expect(stateQty(h, h1Lot, 'reserved')).toBe(0)
    expect(stateQty(h, h1Lot, 'saleable')).toBe(40)
    const sale = await request(h.app).get(`/api/sales/${billed.body.lastSale.id}`).set(authHeaders(cashier))
    expect(sale.body.lines[0]).toMatchObject({ product_id: h1, schedule: 'h1', prescription_line_id: rx.lineId, qty_base: 10 })
    expect(sale.body.sale.prescription_id).toBe(rx.rxId)
    const h1Rows = h.db.prepare('SELECT * FROM h1_register').all() as Array<Record<string, any>>
    expect(h1Rows).toHaveLength(1)
    expect(h1Rows[0]).toMatchObject({ sale_id: billed.body.lastSale.id, patient_name: 'Synthetic H1 Patient', drug_name: 'Demo ColdCare', quantity_base: 10, invoice_no: 'DEMO0001', prescription_ref: 'RX-CRM04-1' })
    const rxAfter = await request(h.app).get(`/api/prescriptions/${rx.rxId}`).set(authHeaders(pharmacist))
    expect(rxAfter.body.status).toBe('fulfilled')
    expect(rxAfter.body.lines[0]).toMatchObject({ fulfilled_qty_base: 10, remaining_qty_base: 0 })

    // A second prescription with too little authorised quantity is rejected at the gate with RX_QUANTITY_EXCEEDED.
    const shortRx = await createRx({ productId: h1, authorizedQtyBase: 10, reference: 'RX-CRM04-2' })
    const twoPack = await postOrder(cashier, orderBody({
      idempotencyKey: 'rx-short-order',
      customerName: 'Short Rx Caller',
      customerPhone: '9000000241',
      lines: [{ productId: h1, unitCode: 'pack', qtyUnits: 2 }],
    }))
    expect(twoPack.status).toBe(200)
    expect((await ready(twoPack.body.id)).status).toBe(200)
    const patchShort = await request(h.app).patch(`/api/staff-orders/${twoPack.body.id}`).set(authHeaders(cashier)).send({ prescriptionId: shortRx.rxId })
    expect(patchShort.status).toBe(200)
    expect(patchShort.body.rxGate).toMatchObject({ required: true, ok: false, code: 'RX_QUANTITY_EXCEEDED' })
    const shortBill = await complete(twoPack.body.id, { idempotencyKey: 'rx-short-bill', sale: { tenders: [{ mode: 'cash', amountPaise: 13000 }] } })
    expect(shortBill.status).toBe(409)
    expect(shortBill.body.error.code).toBe('RX_QUANTITY_EXCEEDED')
    expect(countRows(h, 'SELECT COUNT(*) FROM sales')).toBe(1) // only the first order's invoice
    // The existing OTC lines still bill without any prescription even if a prescription id is linked.
    const otcWithRx = await postOrder(cashier, orderBody({ idempotencyKey: 'otc-rx-order', customerPhone: '9000000242', lines: [{ productId: PARA(), unitCode: 'pack', qtyUnits: 1 }] }))
    expect((await ready(otcWithRx.body.id)).status).toBe(200)
    const otcPatched = await request(h.app).patch(`/api/staff-orders/${otcWithRx.body.id}`).set(authHeaders(cashier)).send({ prescriptionId: shortRx.rxId })
    expect(otcPatched.body).toMatchObject({ rxRequired: false, rxOk: true, prescriptionId: shortRx.rxId })
    expect((await complete(otcWithRx.body.id, { idempotencyKey: 'otc-rx-bill', sale: { tenders: [{ mode: 'cash', amountPaise: 3000 }] } })).status).toBe(200)
  })

  it('links a validly Rx-verified posted invoice to a phone order that has no prescription link of its own (invoice Rx evidence fallback)', async () => {
    const h1 = COLD_H1()
    const h1Lot = lotIdByBatch(h, 'CC-H1-A')
    const rx = await createRx({ productId: h1, authorizedQtyBase: 10, reference: 'RX-CRM04-LINK-1', patientName: 'Synthetic Link Rx Patient' })
    // A normal counter sale under the verified prescription: the invoice carries prescription_id = rx.
    const sale = await request(h.app).post('/api/sales').set(authHeaders(cashier)).send({
      idempotencyKey: 'rx-link-sale',
      items: [{ productId: h1, unitCode: 'pack', qtyUnits: 1 }],
      prescriptionId: rx.rxId,
      tenders: [{ mode: 'cash', amountPaise: 6500 }],
    })
    expect(sale.status).toBe(200)
    expect(sale.body.sale.prescription_id).toBe(rx.rxId)
    expect(sale.body.lines[0]).toMatchObject({ schedule: 'h1', prescription_line_id: rx.lineId, qty_base: 10 })

    // Phone order for the same H1 pack captured with no prescription link (caller sent the Rx later).
    const order = await postOrder(cashier, orderBody({
      idempotencyKey: 'rx-link-order',
      customerName: 'Synthetic Rx Link Caller',
      customerPhone: '9000000243',
      lines: [{ productId: h1, unitCode: 'pack', qtyUnits: 1 }],
    }))
    expect(order.status).toBe(200)
    expect((await ready(order.body.id)).body.status).toBe('ready')
    const before = await getOrder(order.body.id)
    expect(before.body).toMatchObject({ rxRequired: true, rxOk: false, prescriptionId: null })
    expect(before.body.rxGate.code).toBe('RX_REQUIRED')

    // Linking the posted invoice uses the invoice's own verified prescription as Rx evidence.
    const linked = await complete(order.body.id, { idempotencyKey: 'rx-link-complete', saleId: sale.body.sale.id })
    expect(linked.status).toBe(200)
    expect(linked.body.status).toBe('completed')
    expect(linked.body.lastSale).toMatchObject({ id: sale.body.sale.id, invoiceNo: 'DEMO0001', totalPaise: 6500, status: 'posted' })
    expect(linked.body.lines[0]).toMatchObject({ fulfilledQtyBase: 10, remainingQtyBase: 0, readyQtyBase: 0, rxVerified: true })
    // The counter sale consumed saleable stock; linking released the order's 10-base hold without double deduction.
    expect(stateQty(h, h1Lot, 'reserved')).toBe(0)
    expect(stateQty(h, h1Lot, 'saleable')).toBe(40)
    expect(countRows(h, 'SELECT COUNT(*) FROM sales')).toBe(1)
    expect(linked.body.sales).toHaveLength(1)
    // H1 register has only the sale's row (no double count via the order link).
    expect(countRows(h, 'SELECT COUNT(*) FROM h1_register')).toBe(1)
    const rxAfter = await request(h.app).get(`/api/prescriptions/${rx.rxId}`).set(authHeaders(pharmacist))
    expect(rxAfter.body.status).toBe('fulfilled')
    expect(rxAfter.body.lines[0]).toMatchObject({ fulfilled_qty_base: 10, remaining_qty_base: 0 })
  })
})

describe('CRM-04 deposits and completion against finance (FIN-02 / FIN-04)', () => {
  it('records a cash deposit as a finance customer advance, applies it to the invoice on completion and reconciles cash/ledger', async () => {
    const paraId = PARA()
    const order = await postOrder(cashier, orderBody({
      idempotencyKey: 'deposit-order',
      customerName: 'Deposit Caller',
      customerPhone: '9000000250',
      lines: [{ productId: paraId, unitCode: 'pack', qtyUnits: 1 }],
    }))
    expect(order.status).toBe(200)
    const orderId = order.body.id as string
    const shiftId = openShift().id

    const dep = await request(h.app).post(`/api/staff-orders/${orderId}/deposits`).set(authHeaders(cashier)).send({
      idempotencyKey: 'deposit-1',
      amountPaise: 1000,
      mode: 'cash',
      reference: 'CASH-DEP-1',
      note: 'Advance against phone order',
    })
    expect(dep.status).toBe(200)
    // The caller becomes a minimal customer so the finance receipt can be linked to the ledger.
    expect(dep.body.customerId).toBeTruthy()
    expect(dep.body.customerName).toBe('Deposit Caller')
    expect(dep.body.deposits).toHaveLength(1)
    expect(dep.body.depositPaise).toBe(1000)
    expect(dep.body.unappliedDepositPaise).toBe(1000)
    expect(dep.body.depositAppliedToOrderPaise).toBe(0)
    expect(dep.body.deposits[0]).toMatchObject({
      amountPaise: 1000,
      mode: 'cash',
      reference: 'CASH-DEP-1',
      note: 'Advance against phone order',
      receivedBy: userIdByUsername(h, 'cashier'),
      unappliedPaise: 1000,
      appliedToOrderPaise: 0,
    })
    expect(dep.body.depositPayment).toMatchObject({ amountPaise: 1000, mode: 'cash', reference: 'CASH-DEP-1', unappliedPaise: 1000 })
    // Deposit receipt links cannot be deleted at the DB level (append-only history).
    expect(() => h.db.prepare('DELETE FROM staff_order_deposits WHERE order_id = ?').run(orderId)).toThrow(/append-only|retain deposit receipt links/i)
    const paymentId = dep.body.depositPayment.paymentId as string
    // Finance rows: payment receipt, negative ledger entry, cash movement on the open shift.
    const payment = h.db.prepare('SELECT * FROM payments WHERE id = ?').get(paymentId) as Record<string, any>
    expect(payment).toMatchObject({ party_type: 'customer', party_id: dep.body.customerId, amount_paise: 1000, mode: 'cash', status: 'confirmed', business_date: '2026-12-22', shift_id: shiftId })
    const entry = h.db.prepare('SELECT * FROM ledger_entries WHERE id = ?').get(payment.entry_id) as Record<string, any>
    expect(entry).toMatchObject({ party_type: 'customer', party_id: dep.body.customerId, entry_type: 'payment_receipt', doc_type: 'payment', amount_paise: -1000 })
    const depositCash = h.db.prepare("SELECT * FROM cash_movements WHERE reference_type = 'payment' AND reference_id = ?").all(paymentId) as Array<Record<string, any>>
    expect(depositCash).toHaveLength(1)
    expect(depositCash[0]).toMatchObject({ type: 'receipt', amount_paise: 1000, shift_id: shiftId })
    // Audit trail: customer created + linked, order deposit recorded, finance payment created.
    expect(AUDIT('customer.created')).toBe(1)
    expect(AUDIT('staff_order.deposit_recorded', orderId)).toBe(1)
    expect(AUDIT('payment.created')).toBe(1)
    // Deposit is idempotent: replay adds no payment/cash/ledger rows.
    const replay = await request(h.app).post(`/api/staff-orders/${orderId}/deposits`).set(authHeaders(cashier)).send({ idempotencyKey: 'deposit-1', amountPaise: 1000, mode: 'cash', reference: 'CASH-DEP-1', note: 'Advance against phone order' })
    expect(replay.status).toBe(200)
    expect(replay.body.depositPayment.paymentId).toBe(paymentId)
    expect(countRows(h, 'SELECT COUNT(*) FROM payments')).toBe(1)
    expect(countRows(h, 'SELECT COUNT(*) FROM staff_order_deposits')).toBe(1)
    expect(countRows(h, "SELECT COUNT(*) FROM cash_movements WHERE reference_type = 'payment'")).toBe(1)
    expect((await request(h.app).post(`/api/staff-orders/${orderId}/deposits`).set(authHeaders(cashier)).send({ idempotencyKey: 'deposit-1', amountPaise: 2000, mode: 'cash' })).body.error.code).toBe('IDEMPOTENCY_CONFLICT')
    // Deposit permissions: pharmacist lacks payment.manage; stock/accountant lack it or order.manage; accountant (payment.manage) may record.
    expect((await request(h.app).post(`/api/staff-orders/${orderId}/deposits`).set(authHeaders(pharmacist)).send({ idempotencyKey: 'dep-ph', amountPaise: 100, mode: 'upi' })).status).toBe(403)
    expect((await request(h.app).post(`/api/staff-orders/${orderId}/deposits`).set(authHeaders(stock)).send({ idempotencyKey: 'dep-stock', amountPaise: 100, mode: 'upi' })).status).toBe(403)

    // Ready the order (hold + bill target). Tenders must sum to total − deposit: 3000 − 1000 = 2000.
    expect((await ready(orderId)).body.status).toBe('ready')
    const wrongTenders = await complete(orderId, { idempotencyKey: 'deposit-bill-wrong', sale: { tenders: [{ mode: 'cash', amountPaise: 3000 }] } })
    expect(wrongTenders.status).toBe(400)
    expect(wrongTenders.body.error.code).toBe('DEPOSIT_TENDER_MISMATCH')
    expect(wrongTenders.body.error.details).toMatchObject({ totalPaise: 3000, depositToApplyPaise: 1000, expectedTenderPaise: 2000, tendersTotalPaise: 3000, shortfallPaise: 0, excessPaise: 1000 })
    expect(countRows(h, 'SELECT COUNT(*) FROM sales')).toBe(0)
    expect(countRows(h, 'SELECT COUNT(*) FROM allocations')).toBe(0)

    const billed = await complete(orderId, { idempotencyKey: 'deposit-bill', sale: { tenders: [{ mode: 'cash', amountPaise: 2000 }] } })
    expect(billed.status).toBe(200)
    expect(billed.body.status).toBe('completed')
    expect(billed.body.depositAppliedPaise).toBe(1000)
    expect(billed.body.depositAppliedToOrderPaise).toBe(1000)
    expect(billed.body.unappliedDepositPaise).toBe(0)
    expect(billed.body.lastSale).toMatchObject({ invoiceNo: 'DEMO0001', totalPaise: 3000, tendersTotalPaise: 3000, depositAppliedPaise: 1000 })
    const saleId = billed.body.lastSale.id as string
    // Sale tenders: ₹20 cash collected at the counter + ₹10 credit settled by the advance.
    const tenders = h.db.prepare('SELECT mode, amount_paise, status FROM tenders WHERE sale_id = ? ORDER BY rowid').all(saleId) as Array<Record<string, any>>
    expect(tenders.map((t) => [t.mode, t.amount_paise, t.status])).toEqual([['cash', 2000, 'confirmed'], ['credit', 1000, 'confirmed']])
    // The advance is allocated to the invoice's customer ledger entry: balance 0, no outstanding.
    const allocations = h.db.prepare('SELECT * FROM allocations WHERE payment_id = ?').all(paymentId) as Array<Record<string, any>>
    expect(allocations).toHaveLength(1)
    expect(allocations[0]).toMatchObject({ amount_paise: 1000 })
    const saleEntry = h.db.prepare("SELECT * FROM ledger_entries WHERE party_type = 'customer' AND party_id = ? AND doc_type = 'sale' AND doc_id = ?").get(billed.body.customerId, saleId) as Record<string, any>
    expect(saleEntry).toMatchObject({ entry_type: 'sale', doc_type: 'sale', doc_id: saleId, amount_paise: 1000 })
    expect(allocations[0].entry_id).toBe(saleEntry.id)
    const balance = countRows(h, "SELECT COALESCE(SUM(amount_paise), 0) FROM ledger_entries WHERE party_type = 'customer' AND party_id = ?", billed.body.customerId)
    expect(balance).toBe(0)
    // Cash reconciles: ₹10 deposit receipt + ₹20 counter cash = ₹30 collected on the open shift.
    const cash = h.db.prepare('SELECT type, amount_paise FROM cash_movements WHERE shift_id = ? ORDER BY rowid').all(shiftId) as Array<Record<string, any>>
    expect(cash.map((c) => [c.type, c.amount_paise])).toEqual([['receipt', 1000], ['cash_sale', 2000]])
    expect(AUDIT('payment.allocated')).toBe(1)
    expect(billed.body.events.map((e: { action: string }) => e.action)).toEqual(expect.arrayContaining(['deposit_recorded', 'deposit_applied', 'completed']))

    // applyDeposit:false keeps the advance unapplied and requires the full bill total from the caller.
    const second = await postOrder(cashier, orderBody({
      idempotencyKey: 'deposit-order-2',
      customerName: 'Deposit Caller Two',
      customerPhone: '9000000251',
      lines: [{ productId: paraId, unitCode: 'pack', qtyUnits: 1 }],
    }))
    const order2Id = second.body.id as string
    const dep2 = await request(h.app).post(`/api/staff-orders/${order2Id}/deposits`).set(authHeaders(cashier)).send({ idempotencyKey: 'deposit-2', amountPaise: 500, mode: 'upi', reference: 'UPI-DEP-2' })
    expect(dep2.status).toBe(200)
    expect(dep2.body.depositPayment).toMatchObject({ mode: 'upi', unappliedPaise: 500 })
    expect((await ready(order2Id)).body.status).toBe('ready')
    const billed2 = await complete(order2Id, { idempotencyKey: 'deposit-bill-2', applyDeposit: false, sale: { tenders: [{ mode: 'cash', amountPaise: 3000 }] } })
    expect(billed2.status).toBe(200)
    expect(billed2.body.depositAppliedPaise).toBe(0)
    expect(billed2.body.unappliedDepositPaise).toBe(500)
    expect(countRows(h, 'SELECT COUNT(*) FROM allocations WHERE payment_id = ?', dep2.body.depositPayment.paymentId)).toBe(0)
    // The cash bill creates no customer receivable, so the ₹5 advance stays as an unapplied
    // customer credit on the ledger (balance −500) for a later bill or refund; nothing was allocated.
    expect(countRows(h, "SELECT COALESCE(SUM(amount_paise), 0) FROM ledger_entries WHERE party_type = 'customer' AND party_id = ?", billed2.body.customerId)).toBe(-500)

    // Cancelling an order does not move money: the receipt remains an unapplied customer advance.
    const third = await postOrder(cashier, orderBody({ idempotencyKey: 'deposit-order-3', customerName: 'Deposit Cancel Caller', customerPhone: '9000000252' }))
    const dep3 = await request(h.app).post(`/api/staff-orders/${third.body.id}/deposits`).set(authHeaders(cashier)).send({ idempotencyKey: 'deposit-3', amountPaise: 3000, mode: 'cash' })
    expect(dep3.status).toBe(200)
    const cancelled = await request(h.app).post(`/api/staff-orders/${third.body.id}/cancel`).set(authHeaders(cashier)).send({ reason: 'Caller cancelled' })
    expect(cancelled.status).toBe(200)
    expect(cancelled.body.unappliedDepositPaise).toBe(3000)
    expect(countRows(h, 'SELECT COUNT(*) FROM staff_order_deposits WHERE order_id = ?', third.body.id)).toBe(1)
    expect(countRows(h, 'SELECT COUNT(*) FROM payments WHERE id = ?', dep3.body.depositPayment.paymentId)).toBe(1)
    // The advance-covered credit-tender allowance is scoped to the trusted staff-order
    // completion path only (internal cap = that order's unapplied deposit): a regular POS
    // credit sale for this customer must NOT silently net the ₹30 advance — it keeps the
    // unchanged approved-credit-limit checks and is refused, with ledger/sales untouched.
    const advanceCustomerId = cancelled.body.customerId as string
    expect(advanceCustomerId).toBeTruthy()
    // The public sale route cannot opt into the internal advance-cover flag: extra body fields
    // (advanceCreditCoverPaise / allowAdvanceCover) are ignored by the public schema and the
    // advance-covered credit cap remains 0 for every public POST /api/sales.
    const posCredit = await request(h.app).post('/api/sales').set(authHeaders(cashier)).send({
      idempotencyKey: 'pos-credit-with-advance',
      customerId: advanceCustomerId,
      items: [{ productId: paraId, unitCode: 'pack', qtyUnits: 1 }],
      tenders: [{ mode: 'credit', amountPaise: 3000 }],
      advanceCreditCoverPaise: 3000,
      allowAdvanceCover: true,
    })
    expect(posCredit.status).toBe(409)
    expect(posCredit.body.error.code).toBe('CREDIT_NOT_ALLOWED')
    expect(posCredit.body.error.details).toMatchObject({ creditTotalPaise: 3000, advanceCoverPaise: 0, unsecuredCreditPaise: 3000 })
    expect(countRows(h, 'SELECT COUNT(*) FROM sales')).toBe(2)
    expect(countRows(h, "SELECT COALESCE(SUM(amount_paise), 0) FROM ledger_entries WHERE party_type = 'customer' AND party_id = ?", advanceCustomerId)).toBe(-3000)
    // A deposit on a closed order is rejected.
    expect((await request(h.app).post(`/api/staff-orders/${third.body.id}/deposits`).set(authHeaders(cashier)).send({ idempotencyKey: 'deposit-closed', amountPaise: 100, mode: 'cash' })).body.error.code).toBe('ORDER_CANCELLED')
    // Cash deposit with no open shift is refused by the finance receipt boundary (409 NO_OPEN_SHIFT, no rows).
    const fourth = await postOrder(cashier, orderBody({ idempotencyKey: 'deposit-order-4', customerName: 'Deposit No Shift Caller', customerPhone: '9000000253' }))
    const shiftId2 = openShift().id
    h.db.prepare("UPDATE shifts SET status = 'closed', closed_at = ? WHERE id = ?").run('2026-12-22T09:30:00.000Z', shiftId2)
    const paymentsBefore = countRows(h, 'SELECT COUNT(*) FROM payments')
    const noShift = await request(h.app).post(`/api/staff-orders/${fourth.body.id}/deposits`).set(authHeaders(cashier)).send({ idempotencyKey: 'deposit-noshift', amountPaise: 200, mode: 'cash' })
    expect(noShift.status).toBe(409)
    expect(noShift.body.error.code).toBe('NO_OPEN_SHIFT')
    expect(countRows(h, 'SELECT COUNT(*) FROM payments')).toBe(paymentsBefore)
    expect(countRows(h, 'SELECT COUNT(*) FROM staff_order_deposits WHERE order_id = ?', fourth.body.id)).toBe(0)
    // A UPI deposit needs no shift.
    const upiNoShift = await request(h.app).post(`/api/staff-orders/${fourth.body.id}/deposits`).set(authHeaders(cashier)).send({ idempotencyKey: 'deposit-upi-noshift', amountPaise: 200, mode: 'upi' })
    expect(upiNoShift.status).toBe(200)
    expect(upiNoShift.body.depositPaise).toBe(200)
  })
})

describe('CRM-04 linking an existing posted invoice and reconciliation guards', () => {
  it('links a posted sale to an order with correct fulfilment, rejects mismatches/voided invoices, and enforces RBAC', async () => {
    const paraId = PARA()
    const vitcId = VITC()
    const paraLot = lotIdByBatch(h, 'DP500-A')
    const para650 = productBySku(h, 'DEMO-PARA-650').id
    const order = await postOrder(cashier, orderBody({
      idempotencyKey: 'link-order',
      customerName: 'Link Caller',
      customerPhone: '9000000260',
      lines: [{ productId: paraId, unitCode: 'pack', qtyUnits: 2 }, { productId: vitcId, unitCode: 'pack', qtyUnits: 1 }],
    }))
    expect(order.status).toBe(200)
    const orderId = order.body.id as string
    const readyRes = await ready(orderId)
    expect(readyRes.body.status).toBe('ready')
    expect(stateQty(h, paraLot, 'reserved')).toBe(20)

    // Post a normal counter sale for 1 pack of Para (billed from saleable stock; no reservationIds passed).
    const sale = await request(h.app).post('/api/sales').set(authHeaders(cashier)).send({
      idempotencyKey: 'link-sale-1',
      items: [{ productId: paraId, unitCode: 'pack', qtyUnits: 1 }],
      tenders: [{ mode: 'cash', amountPaise: 3000 }],
    })
    expect(sale.status).toBe(200)
    expect(stateQty(h, paraLot, 'saleable')).toBe(90) // 120 − 20 held by the order − 10 sold from saleable

    // Linking releases only the billed units from the order hold (10 remain reserved for the other pack).
    const linked = await complete(orderId, { idempotencyKey: 'link-1', saleId: sale.body.sale.id })
    expect(linked.status).toBe(200)
    expect(linked.body.status).toBe('ready') // remaining: Para 1 pack (held) + Vit C 1 pack (held) → still all ready
    expect(linked.body).toMatchObject({ fulfilledQtyBase: 10, remainingQtyBase: 20, readyQtyBase: 20 })
    expect(linked.body.lines[0]).toMatchObject({ productId: paraId, fulfilledQtyBase: 10, remainingQtyBase: 10, readyQtyBase: 10, saleLineId: sale.body.lines[0].id })
    expect(linked.body.sales).toHaveLength(1)
    expect(linked.body.lastSale).toMatchObject({ id: sale.body.sale.id, invoiceNo: 'DEMO0001', totalPaise: 3000, status: 'posted' })
    expect(stateQty(h, paraLot, 'reserved')).toBe(10) // Vit C's 10 + remaining Para 10
    expect(stateQty(h, paraLot, 'saleable')).toBe(100)
    // Only the 10 billed units were released from the hold: 20 → 10 reserved, never negative.
    expect(stateQty(h, paraLot, 'reserved')).toBeGreaterThanOrEqual(0)

    // Re-linking the same invoice is an idempotent duplicate; a new key with a different sale of a non-order product is rejected.
    const dup = await complete(orderId, { idempotencyKey: 'link-dup', saleId: sale.body.sale.id })
    expect(dup.status).toBe(200)
    expect(dup.body.duplicate).toBe(true)
    expect(countRows(h, 'SELECT COUNT(*) FROM staff_order_sales WHERE order_id = ?', orderId)).toBe(1)

    const otherSale = await request(h.app).post('/api/sales').set(authHeaders(cashier)).send({
      idempotencyKey: 'link-other',
      items: [{ productId: para650, unitCode: 'pack', qtyUnits: 1 }],
      tenders: [{ mode: 'cash', amountPaise: 3600 }],
    })
    expect(otherSale.status).toBe(200)
    const wrongProduct = await complete(orderId, { idempotencyKey: 'link-wrong-product', saleId: otherSale.body.sale.id })
    expect(wrongProduct.status).toBe(409)
    expect(wrongProduct.body.error.code).toBe('ORDER_PRODUCT_MISMATCH')

    // A sale for a product on the order but exceeding the remaining quantity is rejected (Para: 2 ordered, 1 already billed).
    const tooMany = await request(h.app).post('/api/sales').set(authHeaders(cashier)).send({
      idempotencyKey: 'link-too-many',
      items: [{ productId: paraId, unitCode: 'pack', qtyUnits: 2 }],
      tenders: [{ mode: 'cash', amountPaise: 6000 }],
    })
    expect(tooMany.status).toBe(200)
    const exceeds = await complete(orderId, { idempotencyKey: 'link-exceeds', saleId: tooMany.body.sale.id })
    expect(exceeds.status).toBe(409)
    expect(exceeds.body.error.code).toBe('ORDER_QTY_EXCEEDED')
    expect(exceeds.body.error.details).toMatchObject({ orderId, productId: paraId, remainingQtyBase: 10, saleQtyBase: 20 })
    expect(countRows(h, 'SELECT COUNT(*) FROM staff_order_sales WHERE order_id = ?', orderId)).toBe(1)

    // Customer mismatch on an order linked to a saved customer.
    const savedCustomer = customerIdByName(h, 'Demo Customer')
    const custOrder = await postOrder(cashier, {
      idempotencyKey: 'link-customer-order',
      source: 'phone',
      customerId: savedCustomer,
      consentContact: false,
      fulfillmentType: 'pickup',
      lines: [{ productId: vitcId, unitCode: 'pack', qtyUnits: 1 }],
    })
    expect(custOrder.status).toBe(200)
    expect((await ready(custOrder.body.id)).status).toBe(200)
    const walkinSale = await request(h.app).post('/api/sales').set(authHeaders(cashier)).send({
      idempotencyKey: 'link-walkin-sale',
      items: [{ productId: vitcId, unitCode: 'pack', qtyUnits: 1 }],
      tenders: [{ mode: 'cash', amountPaise: 4200 }],
    })
    expect(walkinSale.status).toBe(200)
    const customerMismatch = await complete(custOrder.body.id, { idempotencyKey: 'link-cust-mismatch', saleId: walkinSale.body.sale.id })
    expect(customerMismatch.status).toBe(409)
    expect(customerMismatch.body.error.code).toBe('SALE_CUSTOMER_MISMATCH')

    // A voided invoice cannot be linked.
    const voidable = await request(h.app).post('/api/sales').set(authHeaders(cashier)).send({
      idempotencyKey: 'link-voidable-sale',
      items: [{ productId: vitcId, unitCode: 'pack', qtyUnits: 1 }],
      tenders: [{ mode: 'cash', amountPaise: 4200 }],
    })
    expect(voidable.status).toBe(200)
    expect((await request(h.app).post(`/api/sales/${voidable.body.sale.id}/void`).set(authHeaders(owner)).send({ idempotencyKey: 'link-void', reason: 'mistake' })).status).toBe(200)
    const voidLink = await complete(custOrder.body.id, { idempotencyKey: 'link-voided', saleId: voidable.body.sale.id })
    expect(voidLink.status).toBe(409)
    expect(voidLink.body.error.code).toBe('SALE_NOT_POSTED')

    // RBAC: completion needs order.manage + sale.create; accountant/stock are refused; pharmacist may complete.
    for (const session of [accountant, stock]) {
      const denied = await complete(orderId, { idempotencyKey: `link-denied-${Math.random()}`, saleId: sale.body.sale.id }, session)
      expect(denied.status).toBe(403)
    }
    const pharmacistOrder = await postOrder(pharmacist, orderBody({ idempotencyKey: 'ph-clean-order', customerPhone: '9000000261' }))
    expect((await ready(pharmacistOrder.body.id)).status).toBe(200)
    const phComplete = await complete(pharmacistOrder.body.id, { idempotencyKey: 'ph-complete', sale: { tenders: [{ mode: 'cash', amountPaise: 3000 }] } }, pharmacist)
    expect(phComplete.status).toBe(200)
    expect(phComplete.body.status).toBe('completed')
    // A sale that does not belong to this store/order is a 404 (no cross-store linkage).
    expect((await complete(orderId, { idempotencyKey: 'link-missing', saleId: 'no-such-sale' })).status).toBe(404)
  })

  it('never links one posted invoice to two orders: the second link is 409 SALE_ALREADY_LINKED, the order stays ready and its hold intact', async () => {
    const paraId = PARA()
    const paraLot = lotIdByBatch(h, 'DP500-A')
    const orderA = await postOrder(cashier, orderBody({ idempotencyKey: 'multi-link-a', customerName: 'Multi Link Caller A', customerPhone: '9000000270' }))
    const orderB = await postOrder(cashier, orderBody({ idempotencyKey: 'multi-link-b', customerName: 'Multi Link Caller B', customerPhone: '9000000271' }))
    expect(orderA.status).toBe(200)
    expect(orderB.status).toBe(200)
    expect((await ready(orderA.body.id)).body.status).toBe('ready')
    expect((await ready(orderB.body.id)).body.status).toBe('ready')
    expect(stateQty(h, paraLot, 'reserved')).toBe(20)

    // ONE cash invoice for one pack of Para, billed from saleable stock (no reservationIds).
    const sale = await request(h.app).post('/api/sales').set(authHeaders(cashier)).send({
      idempotencyKey: 'multi-link-sale',
      items: [{ productId: paraId, unitCode: 'pack', qtyUnits: 1 }],
      tenders: [{ mode: 'cash', amountPaise: 3000 }],
    })
    expect(sale.status).toBe(200)
    const saleId = sale.body.sale.id as string

    const first = await complete(orderA.body.id, { idempotencyKey: 'multi-link-1', saleId })
    expect(first.status).toBe(200)
    expect(first.body.status).toBe('completed')
    expect(first.body.sales).toHaveLength(1)

    // Order B attempts to reuse the same posted invoice — rejected before any hold/link write.
    const second = await complete(orderB.body.id, { idempotencyKey: 'multi-link-2', saleId })
    expect(second.status).toBe(409)
    expect(second.body.error.code).toBe('SALE_ALREADY_LINKED')
    expect(second.body.error.details).toMatchObject({ saleId, existingOrderId: orderA.body.id, existingOrderNo: orderA.body.orderNo, orderId: orderB.body.id })
    expect(second.body.error.details.existingLinkId).toBeTruthy()

    // B is untouched: still ready with its 10-base hold, nothing fulfilled, no link/event/audit written.
    const b = await getOrder(orderB.body.id)
    expect(b.body).toMatchObject({ status: 'ready', fulfilledQtyBase: 0, readyQtyBase: 10, remainingQtyBase: 10, saleId: null, allFulfilled: false })
    expect(b.body.sales).toEqual([])
    expect(b.body.events.map((e: { action: string }) => e.action)).toEqual(['created', 'ready_updated'])
    expect(stateQty(h, paraLot, 'reserved')).toBe(10)
    expect(stateQty(h, paraLot, 'saleable')).toBe(100) // 120 − 10 A hold − 10 sold − 10 B hold + 10 A hold released
    expect(countRows(h, 'SELECT COUNT(*) FROM staff_order_sales WHERE order_id = ?', orderB.body.id)).toBe(0)
    expect(countRows(h, 'SELECT COUNT(*) FROM staff_order_sales WHERE sale_id = ?', saleId)).toBe(1)
    expect(AUDIT('staff_order.sale_linked', orderB.body.id)).toBe(0)
    expect(AUDIT('staff_order.completed', orderB.body.id)).toBe(0)
    expect(countRows(h, 'SELECT COUNT(*) FROM sales')).toBe(1)
    // DB backstop: a raw duplicate link for the same sale is refused by the unique (store_id, sale_id) index.
    expect(() =>
      h.db
        .prepare('INSERT INTO staff_order_sales(id, store_id, order_id, sale_id, amount_paise, linked_by, linked_at) VALUES (?, ?, ?, ?, 3000, ?, ?)')
        .run('raw-dup-link', storeIdOf(h), orderB.body.id, saleId, userIdByUsername(h, 'cashier'), '2026-12-22T09:00:00.000Z'),
    ).toThrow(/UNIQUE/i)
    // Invoice-link history cannot be deleted (append-only history trigger).
    expect(() => h.db.prepare('DELETE FROM staff_order_sales WHERE sale_id = ?').run(saleId)).toThrow(/append-only|retain invoice link history/i)

    // B can still be fulfilled properly with its own invoice (and only consumes its own hold).
    const bBill = await complete(orderB.body.id, { idempotencyKey: 'multi-link-3', sale: { tenders: [{ mode: 'cash', amountPaise: 3000 }] } })
    expect(bBill.status).toBe(200)
    expect(bBill.body.status).toBe('completed')
    expect(bBill.body.lastSale).toMatchObject({ invoiceNo: 'DEMO0002', totalPaise: 3000, status: 'posted' })
    expect(bBill.body.sales).toHaveLength(1)
    expect(stateQty(h, paraLot, 'reserved')).toBe(0)
    expect(countRows(h, 'SELECT COUNT(*) FROM staff_order_sales WHERE sale_id = ?', saleId)).toBe(1)
  })
})

describe('CRM-04 advance-covered credit scoping (architect ruling: trusted staff-order path only)', () => {
  it('applies a deposit that fully covers the invoice for a limit-0 customer (no credit limit needed)', async () => {
    const order = await postOrder(cashier, orderBody({ idempotencyKey: 'full-cover-order', customerName: 'Full Cover Caller', customerPhone: '9000000280' }))
    expect(order.status).toBe(200)
    const orderId = order.body.id as string
    expect((await ready(orderId)).body.status).toBe('ready')
    const dep = await request(h.app).post(`/api/staff-orders/${orderId}/deposits`).set(authHeaders(cashier)).send({ idempotencyKey: 'full-cover-dep', amountPaise: 3000, mode: 'cash', reference: 'FULL-DEP-1' })
    expect(dep.status).toBe(200)
    expect(dep.body.unappliedDepositPaise).toBe(3000)
    const customerId = dep.body.customerId as string
    expect(countRows(h, 'SELECT credit_limit_paise FROM customers WHERE id = ?', customerId)).toBe(0)

    // No caller tenders: the ₹30 advance covers the whole ₹30 invoice as a credit tender.
    const billed = await complete(orderId, { idempotencyKey: 'full-cover-complete', sale: {} })
    expect(billed.status).toBe(200)
    expect(billed.body.status).toBe('completed')
    expect(billed.body.lastSale).toMatchObject({ invoiceNo: 'DEMO0001', totalPaise: 3000, tendersTotalPaise: 3000, depositAppliedPaise: 3000 })
    expect(billed.body.depositPaise).toBe(3000)
    expect(billed.body.unappliedDepositPaise).toBe(0)
    expect(billed.body.depositAppliedToOrderPaise).toBe(3000)
    const tenders = h.db.prepare('SELECT mode, amount_paise, status FROM tenders WHERE sale_id = ? ORDER BY rowid').all(billed.body.lastSale.id) as Array<Record<string, any>>
    expect(tenders.map((t) => [t.mode, t.amount_paise, t.status])).toEqual([['credit', 3000, 'confirmed']])
    const paymentId = dep.body.depositPayment.paymentId as string
    expect(countRows(h, 'SELECT COUNT(*) FROM allocations WHERE payment_id = ?', paymentId)).toBe(1)
    expect(countRows(h, 'SELECT COALESCE(SUM(amount_paise), 0) FROM allocations WHERE payment_id = ?', paymentId)).toBe(3000)
    // Ledger: advance receipt −₹30 + sale credit +₹30, fully allocated → customer balance 0.
    expect(countRows(h, "SELECT COALESCE(SUM(amount_paise), 0) FROM ledger_entries WHERE party_type = 'customer' AND party_id = ?", customerId)).toBe(0)
  })

  it('uses a partial deposit plus caller-approved credit within the limit, and refuses unsecured credit beyond the limit', async () => {
    const order = await postOrder(cashier, orderBody({ idempotencyKey: 'partial-limit-order', customerName: 'Partial Limit Caller', customerPhone: '9000000281' }))
    const orderId = order.body.id as string
    expect((await ready(orderId)).body.status).toBe('ready')
    const dep = await request(h.app).post(`/api/staff-orders/${orderId}/deposits`).set(authHeaders(cashier)).send({ idempotencyKey: 'partial-limit-dep', amountPaise: 1000, mode: 'cash' })
    expect(dep.status).toBe(200)
    const customerId = dep.body.customerId as string

    // Credit limit ₹15: the caller wants to put the ₹20 balance on credit → unsecured ₹20 exceeds it.
    h.db.prepare('UPDATE customers SET credit_limit_paise = 1500 WHERE id = ?').run(customerId)
    const over = await complete(orderId, { idempotencyKey: 'partial-limit-over', sale: { tenders: [{ mode: 'credit', amountPaise: 2000 }] } })
    expect(over.status).toBe(409)
    expect(over.body.error.code).toBe('CREDIT_LIMIT_EXCEEDED')
    expect(over.body.error.details).toMatchObject({ creditLimitPaise: 1500, creditTotalPaise: 3000, outstandingPaise: -1000, advanceCoverPaise: 1000, unsecuredCreditPaise: 2000 })
    expect(countRows(h, 'SELECT COUNT(*) FROM sales')).toBe(0)
    expect(stateQty(h, lotIdByBatch(h, 'DP500-A'), 'reserved')).toBe(10) // hold preserved after the refusal

    // With a ₹50 limit the same split is accepted: ₹10 deposit advance + ₹20 approved caller credit.
    h.db.prepare('UPDATE customers SET credit_limit_paise = 5000 WHERE id = ?').run(customerId)
    const ok = await complete(orderId, { idempotencyKey: 'partial-limit-ok', sale: { tenders: [{ mode: 'credit', amountPaise: 2000 }] } })
    expect(ok.status).toBe(200)
    expect(ok.body.status).toBe('completed')
    expect(ok.body.lastSale).toMatchObject({ invoiceNo: 'DEMO0001', totalPaise: 3000, tendersTotalPaise: 3000, depositAppliedPaise: 1000 })
    const tenders = h.db.prepare('SELECT mode, amount_paise FROM tenders WHERE sale_id = ? ORDER BY rowid').all(ok.body.lastSale.id) as Array<Record<string, any>>
    expect(tenders.map((t) => [t.mode, t.amount_paise])).toEqual([['credit', 2000], ['credit', 1000]])
    // ₹20 remains on the customer's ledger as approved credit; the ₹10 advance is allocated to this invoice.
    expect(countRows(h, "SELECT COALESCE(SUM(amount_paise), 0) FROM ledger_entries WHERE party_type = 'customer' AND party_id = ?", customerId)).toBe(2000)
    expect(countRows(h, 'SELECT COUNT(*) FROM allocations WHERE payment_id = ?', dep.body.depositPayment.paymentId)).toBe(1)
    expect(ok.body.depositAppliedToOrderPaise).toBe(1000)
    expect(ok.body.unappliedDepositPaise).toBe(0)
  })

  it('uses only the unapplied advance when older dues were auto-allocated, then applies the remainder to the new invoice', async () => {
    // Order 1: ₹5 deposit + ₹25 caller credit, approved limit ₹50 → ₹25 left outstanding.
    const first = await postOrder(cashier, orderBody({ idempotencyKey: 'adv-dues-order-1', customerName: 'Advance Dues Caller', customerPhone: '9000000282' }))
    const firstId = first.body.id as string
    expect((await ready(firstId)).body.status).toBe('ready')
    const firstDep = await request(h.app).post(`/api/staff-orders/${firstId}/deposits`).set(authHeaders(cashier)).send({ idempotencyKey: 'adv-dues-dep-1', amountPaise: 500, mode: 'cash' })
    expect(firstDep.status).toBe(200)
    const customerId = firstDep.body.customerId as string
    h.db.prepare('UPDATE customers SET credit_limit_paise = 5000 WHERE id = ?').run(customerId)
    const firstBill = await complete(firstId, { idempotencyKey: 'adv-dues-complete-1', sale: { tenders: [{ mode: 'credit', amountPaise: 2500 }] } })
    expect(firstBill.status).toBe(200)
    expect(firstBill.body.status).toBe('completed')
    expect(countRows(h, "SELECT COALESCE(SUM(amount_paise), 0) FROM ledger_entries WHERE party_type = 'customer' AND party_id = ?", customerId)).toBe(2500)

    // Order 2: ₹35 deposit auto-allocates ₹25 to the older dues, leaving ₹10 unapplied advance.
    const second = await postOrder(cashier, orderBody({ idempotencyKey: 'adv-dues-order-2', customerName: 'Advance Dues Caller', customerPhone: '9000000282' }))
    const secondId = second.body.id as string
    expect(second.body.customerId).toBe(customerId) // auto-linked unique customer by phone
    expect((await ready(secondId)).body.status).toBe('ready')
    const secondDep = await request(h.app).post(`/api/staff-orders/${secondId}/deposits`).set(authHeaders(cashier)).send({ idempotencyKey: 'adv-dues-dep-2', amountPaise: 3500, mode: 'cash', reference: 'ADV-DUES-2' })
    expect(secondDep.status).toBe(200)
    expect(secondDep.body.unappliedDepositPaise).toBe(1000)
    expect(secondDep.body.deposits[0].appliedToOrderPaise).toBe(0)
    const secondPaymentId = secondDep.body.depositPayment.paymentId as string
    expect(countRows(h, 'SELECT COALESCE(SUM(amount_paise), 0) FROM allocations WHERE payment_id = ?', secondPaymentId)).toBe(2500)

    // Completion: ₹10 of the advance covers the credit tender, ₹20 collected in cash. No unsecured credit.
    const secondBill = await complete(secondId, { idempotencyKey: 'adv-dues-complete-2', sale: { tenders: [{ mode: 'cash', amountPaise: 2000 }] } })
    expect(secondBill.status).toBe(200)
    expect(secondBill.body.status).toBe('completed')
    expect(secondBill.body.lastSale).toMatchObject({ invoiceNo: 'DEMO0002', totalPaise: 3000, tendersTotalPaise: 3000, depositAppliedPaise: 1000 })
    expect(secondBill.body.depositAppliedToOrderPaise).toBe(1000)
    expect(secondBill.body.unappliedDepositPaise).toBe(0)
    // The second payment (₹35) covers what remains of the older dues (₹20 on the caller-credit entry
    // + ₹5 on the earlier auto-credit entry, whose ₹5 was already covered by the first advance) plus
    // this invoice's ₹10 advance-covered credit = ₹35; the ledger nets to 0.
    const allocs = h.db.prepare('SELECT amount_paise FROM allocations WHERE payment_id = ? ORDER BY amount_paise ASC').all(secondPaymentId) as Array<{ amount_paise: number }>
    expect(allocs.map((a) => a.amount_paise)).toEqual([500, 1000, 2000])
    expect(countRows(h, "SELECT COALESCE(SUM(amount_paise), 0) FROM ledger_entries WHERE party_type = 'customer' AND party_id = ?", customerId)).toBe(0)
    expect(countRows(h, 'SELECT COUNT(*) FROM allocations WHERE payment_id = ?', firstDep.body.depositPayment.paymentId)).toBe(1)
  })
})

describe('CRM-04 void / return after completion and state coherence (architect ruling)', () => {
  it('voiding a linked invoice reopens the order, clears completed/sale header, keeps the voided link, and re-completion never double-applies the deposit', async () => {
    const order = await postOrder(cashier, orderBody({ idempotencyKey: 'void-reopen-order', customerName: 'Void Deposit Caller', customerPhone: '9000000283' }))
    const orderId = order.body.id as string
    expect((await ready(orderId)).body.status).toBe('ready')
    const dep = await request(h.app).post(`/api/staff-orders/${orderId}/deposits`).set(authHeaders(cashier)).send({ idempotencyKey: 'void-reopen-dep', amountPaise: 1000, mode: 'cash', reference: 'VOID-DEP-1' })
    expect(dep.status).toBe(200)
    const paymentId = dep.body.depositPayment.paymentId as string
    const firstBill = await complete(orderId, { idempotencyKey: 'void-reopen-bill', sale: { tenders: [{ mode: 'cash', amountPaise: 2000 }] } })
    expect(firstBill.status).toBe(200)
    expect(firstBill.body.status).toBe('completed')
    const customerId = firstBill.body.customerId as string
    const saleId = firstBill.body.lastSale.id as string
    expect(countRows(h, 'SELECT COUNT(*) FROM allocations WHERE payment_id = ?', paymentId)).toBe(1)
    expect(countRows(h, "SELECT COALESCE(SUM(amount_paise), 0) FROM ledger_entries WHERE party_type = 'customer' AND party_id = ?", customerId)).toBe(0)

    // Owner voids the linked invoice (confirmed cash tender → open shift exists in the seed).
    const voidRes = await request(h.app).post(`/api/sales/${saleId}/void`).set(authHeaders(owner)).send({ idempotencyKey: 'void-reopen-void', reason: 'Billed to the wrong order' })
    expect(voidRes.status).toBe(200)

    // (a) GET reconciles: no longer fulfilled → reopened to waiting; completed_at/sale_id/linked_at cleared.
    const reopened = await getOrder(orderId)
    expect(reopened.status).toBe(200)
    expect(reopened.body).toMatchObject({ status: 'waiting', completedAt: null, saleId: null, linkedAt: null, fulfilledQtyBase: 0, readyQtyBase: 0, remainingQtyBase: 10 })
    // staff_order_sales history is retained and shows the voided invoice.
    expect(reopened.body.sales).toHaveLength(1)
    expect(reopened.body.sales[0]).toMatchObject({ saleId, invoiceNo: 'DEMO0001', status: 'voided' })
    expect(reopened.body.sales[0].linkId).toBeTruthy()
    // Deposit allocation is NOT auto-unwound (documented POC gap): the ₹10 receipt stays allocated to the
    // voided invoice, so unapplied is truthfully 0 and a later completion can never apply it twice.
    expect(reopened.body.depositPaise).toBe(1000)
    expect(reopened.body.unappliedDepositPaise).toBe(0)
    expect(reopened.body.depositAppliedToOrderPaise).toBe(1000)
    expect(countRows(h, 'SELECT COUNT(*) FROM allocations WHERE payment_id = ?', paymentId)).toBe(1)
    // The void's negative ledger entry leaves the customer with a ₹10 credit (same as any voided paid credit invoice).
    expect(countRows(h, "SELECT COALESCE(SUM(amount_paise), 0) FROM ledger_entries WHERE party_type = 'customer' AND party_id = ?", customerId)).toBe(-1000)

    // (b) The list reconciles completed/voided orders too — list and GET agree.
    const listed = await request(h.app).get('/api/staff-orders?limit=200').set(authHeaders(cashier))
    const listedRow = listed.body.items.find((o: { id: string }) => o.id === orderId)
    expect(listedRow).toMatchObject({ status: 'waiting', completedAt: null, saleId: null, linkedAt: null, fulfilledQtyBase: 0, remainingQtyBase: 10 })
    expect(listedRow.sales[0].status).toBe('voided')

    // (c) Re-ready (void restores stock; consumed holds are not auto-restored) and re-complete with a NEW invoice.
    expect((await ready(orderId)).body.status).toBe('ready')
    const rebilled = await complete(orderId, { idempotencyKey: 'void-reopen-rebill', sale: { tenders: [{ mode: 'cash', amountPaise: 3000 }] } })
    expect(rebilled.status).toBe(200)
    expect(rebilled.body.status).toBe('completed')
    expect(rebilled.body.lastSale).toMatchObject({ invoiceNo: 'DEMO0002', totalPaise: 3000, depositAppliedPaise: 0, tendersTotalPaise: 3000 })
    expect(rebilled.body.saleId).toBe(rebilled.body.lastSale.id)
    expect(rebilled.body.completedAt).toBeTruthy()
    expect(rebilled.body.sales.map((s: { status: string }) => s.status)).toEqual(['voided', 'posted'])
    // No double-apply: the same advance is still allocated exactly once (₹10) and unapplied stays 0.
    expect(rebilled.body.depositAppliedToOrderPaise).toBe(1000)
    expect(rebilled.body.unappliedDepositPaise).toBe(0)
    expect(countRows(h, 'SELECT COUNT(*) FROM allocations WHERE payment_id = ?', paymentId)).toBe(1)
    expect(countRows(h, 'SELECT COALESCE(SUM(amount_paise), 0) FROM allocations WHERE payment_id = ?', paymentId)).toBe(1000)
    expect(countRows(h, "SELECT COALESCE(SUM(amount_paise), 0) FROM ledger_entries WHERE party_type = 'customer' AND party_id = ?", customerId)).toBe(-1000)
    expect(countRows(h, 'SELECT COUNT(*) FROM sales WHERE status = ?', 'posted')).toBe(1)
    expect(countRows(h, 'SELECT COUNT(*) FROM staff_order_sales WHERE order_id = ?', orderId)).toBe(2)
    expect(stateQty(h, lotIdByBatch(h, 'DP500-A'), 'reserved')).toBe(0)
  })

  it('a sales return on a linked invoice is an after-sales event: the order stays completed and its fulfilment/link are unchanged', async () => {
    const order = await postOrder(cashier, orderBody({ idempotencyKey: 'return-contract-order', customerName: 'Return Contract Caller', customerPhone: '9000000284' }))
    const orderId = order.body.id as string
    expect((await ready(orderId)).body.status).toBe('ready')
    const billed = await complete(orderId, { idempotencyKey: 'return-contract-bill', sale: { tenders: [{ mode: 'cash', amountPaise: 3000 }] } })
    expect(billed.status).toBe(200)
    expect(billed.body.status).toBe('completed')
    const saleId = billed.body.lastSale.id as string
    const saleLineId = billed.body.lines[0].saleLineId as string
    expect(saleLineId).toBeTruthy()

    const ret = await request(h.app).post(`/api/sales/${saleId}/returns`).set(authHeaders(cashier)).send({
      idempotencyKey: 'return-contract-1',
      items: [{ saleLineId, qtyBase: 10 }],
      reason: 'Customer returned the sealed strip',
      refundMode: 'cash',
    })
    expect(ret.status).toBe(200)
    expect(countRows(h, 'SELECT COUNT(*) FROM sale_returns WHERE sale_id = ?', saleId)).toBe(1)

    // Chosen contract: a return is after-sales and does not reopen the order (the sale remains posted;
    // the return is tracked on the invoice/ledger and the customer's money is refunded there).
    const after = await getOrder(orderId)
    expect(after.status).toBe(200)
    expect(after.body).toMatchObject({ status: 'completed', fulfilledQtyBase: 10, remainingQtyBase: 0, allFulfilled: true })
    expect(after.body.completedAt).toBeTruthy()
    expect(after.body.saleId).toBe(saleId)
    expect(after.body.sales).toHaveLength(1)
    expect(after.body.sales[0]).toMatchObject({ saleId, status: 'posted' })
    expect(countRows(h, 'SELECT COUNT(*) FROM staff_order_sales WHERE order_id = ?', orderId)).toBe(1)
    const listed = await request(h.app).get('/api/staff-orders?limit=200').set(authHeaders(cashier))
    expect(listed.body.items.find((o: { id: string }) => o.id === orderId)).toMatchObject({ status: 'completed', fulfilledQtyBase: 10 })
  })
})

