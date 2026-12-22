/**
 * CRM-02 follow-up: reservation expiry sweep + consume-on-sale lifecycle.
 *
 * Covers:
 *  - expiry sweep on read + explicit endpoint, idempotent release reserved -> saleable, audit;
 *  - customer-request state reconciliation when holds expire or are released;
 *  - full/partial consumption at sale commit (reserved-state outflow, consumed_sale_id links);
 *  - expired/recalled holds are never consumed; the sale falls back to restored saleable stock;
 *  - generic customer holds auto-consume, manual holds via explicit reservationIds;
 *  - request auto-link when unambiguous (single ready request for customer+product);
 *  - retry/idempotency, concurrent same-request sales, injected late failure rollback;
 *  - permissions on the explicit sweep endpoint.
 *
 * All fixtures are synthetic: seeded demo store + the shared sales test product helpers.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'

vi.setConfig({ testTimeout: 120000, hookTimeout: 120000 })

import { DEMO, authHeaders, login, makeHarness, type TestHarness } from '../helpers/app'
import { createCustomer, createTestProduct, para80, stateQty } from './sales-fixtures'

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

async function sessions(h: TestHarness, roles: RoleKey[]): Promise<Record<RoleKey, Session>> {
  const out = {} as Record<RoleKey, Session>
  for (const role of roles) {
    const creds = DEMO[role] as readonly [string, string]
    out[role] = await login(h.app, creds[0], creds[1])
  }
  return out
}

/** A ₹80 / 10-tablet strip: loose tablet = 800 paise, 12% tax-inclusive => total = 800 * qty. */
const TABLET_PAISE = 800

function saleBody(productId: string, qtyUnits: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const amountPaise = qtyUnits * TABLET_PAISE
  return {
    items: [{ productId, unitCode: 'tablet', qtyUnits }],
    tenders: [{ mode: 'cash', amountPaise, tenderedPaise: amountPaise }],
    ...extra,
  }
}

interface RequestSetup {
  request: any
  reservationIds: string[]
}

/** Create a customer request and reserve `qtyBase` units (ready), optionally with a hold expiry. */
async function createReadyRequest(
  h: TestHarness,
  session: Session,
  input: { customerId: string; productId: string; qtyBase: number; expiresAt?: string; createShortage?: boolean },
): Promise<RequestSetup> {
  const created = await request(h.app)
    .post('/api/customer-requests')
    .set(authHeaders(session))
    .send({ customerId: input.customerId, productId: input.productId, qtyBase: input.qtyBase, createShortage: input.createShortage ?? true })
  expect(created.status).toBe(200)
  const ready = await request(h.app)
    .patch(`/api/customer-requests/${created.body.id}`)
    .set(authHeaders(session))
    .send({ status: 'ready', readyQtyBase: input.qtyBase, ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}) })
  expect(ready.status).toBe(200)
  return {
    request: ready.body,
    reservationIds: ready.body.reservations.filter((r: any) => r.status === 'active').map((r: any) => r.id as string),
  }
}

function reservationRow(h: TestHarness, id: string): any {
  return h.db.prepare('SELECT * FROM reservations WHERE id = ?').get(id)
}

function requestReservationRows(h: TestHarness, requestId: string): any[] {
  return h.db.prepare("SELECT * FROM reservations WHERE source_type = 'customer_request' AND source_id = ? ORDER BY rowid ASC").all(requestId) as any[]
}

function requestRow(h: TestHarness, id: string): any {
  return h.db.prepare('SELECT * FROM customer_requests WHERE id = ?').get(id)
}

function auditRows(h: TestHarness, action: string, entityId?: string): any[] {
  return (
    entityId
      ? h.db.prepare('SELECT * FROM audit_events WHERE action = ? AND entity_id = ? ORDER BY rowid ASC').all(action, entityId)
      : h.db.prepare('SELECT * FROM audit_events WHERE action = ? ORDER BY rowid ASC').all(action)
  ) as any[]
}

function saleAuditMeta(h: TestHarness, saleId: string): any {
  const row = h.db.prepare("SELECT * FROM audit_events WHERE action = 'sale.posted' AND entity_id = ?").get(saleId) as any
  return JSON.parse(row.metadata_json)
}

function saleMoveRows(h: TestHarness, saleId: string): Array<{ state: string; qty_delta: number }> {
  return h.db.prepare("SELECT state, qty_delta FROM stock_movements WHERE source_type = 'sale' AND source_id = ? ORDER BY rowid ASC").all(saleId) as any[]
}

function totalMovementCount(h: TestHarness): number {
  return Number((h.db.prepare('SELECT COUNT(*) AS c FROM stock_movements').get() as { c: number }).c)
}

describe('CRM-02 reservation expiry sweep', () => {
  it('expires elapsed holds on read and via the explicit endpoint, releasing reserved -> saleable idempotently with audit and permissions', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'cashier', 'accountant'])
    const para = para80(h.db)
    const lotId = para.lotIds[0]
    expect(stateQty(h.db, lotId, 'saleable')).toBe(120)

    // A expires at 10:00Z, B never expires, C expires at 12:00Z (clock starts at 09:00Z).
    const a = await request(h.app).post('/api/reservations').set(authHeaders(s.owner)).send({ lotId, qtyBase: 30, sourceType: 'manual', sourceId: 'sweep-a', expiresAt: '2026-12-22T10:00:00.000Z' })
    const b = await request(h.app).post('/api/reservations').set(authHeaders(s.owner)).send({ lotId, qtyBase: 20, sourceType: 'manual', sourceId: 'sweep-b' })
    const c = await request(h.app).post('/api/reservations').set(authHeaders(s.owner)).send({ lotId, qtyBase: 10, sourceType: 'manual', sourceId: 'sweep-c', expiresAt: '2026-12-22T12:00:00.000Z' })
    expect([a.status, b.status, c.status]).toEqual([200, 200, 200])
    expect(stateQty(h.db, lotId, 'saleable')).toBe(60)
    expect(stateQty(h.db, lotId, 'reserved')).toBe(60)

    // Before expiry nothing is swept, and creating an already-past hold is rejected.
    const before = await request(h.app).get('/api/reservations?status=active&lotId=' + lotId).set(authHeaders(s.owner))
    expect(before.body.total).toBe(3)
    const past = await request(h.app).post('/api/reservations').set(authHeaders(s.owner)).send({ lotId, qtyBase: 1, sourceType: 'manual', expiresAt: '2026-12-22T08:00:00.000Z' })
    expect(past.status).toBe(400)
    expect(past.body.error.code).toBe('INVALID_EXPIRY')

    // 11:00Z: a plain list read sweeps A (expired) but leaves B and C active; stock returns to saleable.
    h.setNow(new Date('2026-12-22T11:00:00.000Z'))
    const active = await request(h.app).get('/api/reservations?status=active&lotId=' + lotId).set(authHeaders(s.cashier))
    expect(active.status).toBe(200)
    expect(active.body.items.map((r: any) => r.id).sort()).toEqual([b.body.reservation.id, c.body.reservation.id].sort())
    expect(stateQty(h.db, lotId, 'saleable')).toBe(90)
    expect(stateQty(h.db, lotId, 'reserved')).toBe(30)
    const detailA = await request(h.app).get(`/api/reservations/${a.body.reservation.id}`).set(authHeaders(s.owner))
    expect(detailA.body.reservation).toMatchObject({
      id: a.body.reservation.id, status: 'expired', qtyBase: 30, consumedAt: null, consumedSaleId: null,
      expiresAt: '2026-12-22T10:00:00.000Z', releasedAt: '2026-12-22T11:00:00.000Z',
    })
    // Swept rows cannot be released again.
    const releaseExpired = await request(h.app).post(`/api/reservations/${a.body.reservation.id}/release`).set(authHeaders(s.owner)).send({})
    expect(releaseExpired.status).toBe(409)
    expect(releaseExpired.body.error.code).toBe('RESERVATION_NOT_ACTIVE')

    // 12:30Z: explicit sweep expires C; cashier (sale.create) may run it, accountant may not.
    h.setNow(new Date('2026-12-22T12:30:00.000Z'))
    const forbidden = await request(h.app).post('/api/reservations/expire').set(authHeaders(s.accountant)).send({})
    expect(forbidden.status).toBe(403)
    expect((await request(h.app).post('/api/reservations/expire')).status).toBe(401)
    const sweep = await request(h.app).post('/api/reservations/expire').set(authHeaders(s.cashier)).send({ reason: 'Shift-start housekeeping' })
    expect(sweep.status).toBe(200)
    expect(sweep.body.expiredIds).toEqual([c.body.reservation.id])
    expect(sweep.body.releasedQtyBase).toBe(10)
    expect(sweep.body.customerRequestsUpdated).toEqual([])
    expect(stateQty(h.db, lotId, 'saleable')).toBe(100)
    expect(stateQty(h.db, lotId, 'reserved')).toBe(20)

    // Idempotent repeat: nothing further expires, no new movement/audit.
    const movementsBeforeRepeat = totalMovementCount(h)
    const again = await request(h.app).post('/api/reservations/expire').set(authHeaders(s.owner)).send({})
    expect(again.status).toBe(200)
    expect(again.body.expiredIds).toEqual([])
    expect(again.body.releasedQtyBase).toBe(0)
    expect(totalMovementCount(h)).toBe(movementsBeforeRepeat)

    // One expiry audit per reservation, with release details and the caller's reason.
    const expiryAudits = auditRows(h, 'inventory.reservation.expired')
    expect(expiryAudits.map((x) => x.entity_id).sort()).toEqual([a.body.reservation.id, c.body.reservation.id].sort())
    const auditA = expiryAudits.find((x) => x.entity_id === a.body.reservation.id)
    expect(JSON.parse(auditA.after_json)).toMatchObject({
      status: 'expired', qtyBase: 30, releasedQtyBase: 30, unreleasedQtyBase: 0, sweepReason: 'expires_at_elapsed', sweptAt: '2026-12-22T11:00:00.000Z',
    })
    expect(expiryAudits.find((x) => x.entity_id === c.body.reservation.id).reason).toBe('Shift-start housekeeping')

    // Releasing the still-active non-expiring hold B restores the remaining 20.
    const releaseB = await request(h.app).post(`/api/reservations/${b.body.reservation.id}/release`).set(authHeaders(s.owner)).send({ reason: 'no longer needed' })
    expect(releaseB.status).toBe(200)
    expect(releaseB.body.reservation.status).toBe('released')
    expect(stateQty(h.db, lotId, 'saleable')).toBe(120)
    expect(stateQty(h.db, lotId, 'reserved')).toBe(0)
    const releasedAudit = auditRows(h, 'inventory.reservation.released', b.body.reservation.id)
    expect(releasedAudit).toHaveLength(1)
  })

  it('moves a recalled batch hold to recalled (never saleable) and does not make recalled stock saleable', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'cashier'])
    const para = para80(h.db)
    const lotId = para.lotIds[0]
    const batchNo = (h.db.prepare('SELECT batch_no FROM lots WHERE id = ?').get(lotId) as { batch_no: string }).batch_no
    const held = await request(h.app).post('/api/reservations').set(authHeaders(s.owner)).send({ lotId, qtyBase: 10, sourceType: 'manual', sourceId: 'recall-sweep' })
    expect(held.status, JSON.stringify(held.body)).toBe(200)
    expect(stateQty(h.db, lotId, 'saleable')).toBe(110)
    expect(stateQty(h.db, lotId, 'reserved')).toBe(10)
    const recalled = await request(h.app).post('/api/inventory/recalls').set(authHeaders(s.owner)).send({ productId: para.productId, batchNo, reason: 'Synthetic safety recall (reservation sweep)' })
    expect(recalled.status, JSON.stringify(recalled.body)).toBe(200)
    // createRecall now sweeps the batch's active holds immediately: the held 10 units join the
    // recall (recalled 120), never saleable stock; the hold is expired and reconciled.
    expect(stateQty(h.db, lotId, 'saleable')).toBe(0)
    expect(stateQty(h.db, lotId, 'recalled')).toBe(120)
    expect(stateQty(h.db, lotId, 'reserved')).toBe(0)
    const swept = await request(h.app).post('/api/reservations/expire').set(authHeaders(s.owner)).send({ reason: 'Recall sweep' })
    expect(swept.status).toBe(200)
    expect(swept.body.expiredIds).toEqual([])
    const expired = reservationRow(h, held.body.reservation.id)
    expect(expired.status).toBe('expired')
    const audits = auditRows(h, 'inventory.reservation.expired', held.body.reservation.id)
    expect(audits).toHaveLength(1)
    expect(JSON.parse(audits[0].after_json)).toMatchObject({ sweepReason: 'lot_recalled', status: 'expired', releasedQtyBase: 10 })
    // A second explicit sweep is idempotent.
    const again = await request(h.app).post('/api/reservations/expire').set(authHeaders(s.owner)).send({})
    expect(again.body.expiredIds).toEqual([])
  })

  it('prefers an active recall over elapsed expiry when both triggers apply to a hold', async () => {
    const h = harness()
    const s = await sessions(h, ['owner'])
    const para = para80(h.db)
    const lotId = para.lotIds[0]
    const batchNo = (h.db.prepare('SELECT batch_no FROM lots WHERE id = ?').get(lotId) as { batch_no: string }).batch_no
    const held = await request(h.app).post('/api/reservations').set(authHeaders(s.owner)).send({ lotId, qtyBase: 10, sourceType: 'manual', sourceId: 'recall-precedence', expiresAt: '2026-12-22T10:00:00.000Z' })
    expect(held.status, JSON.stringify(held.body)).toBe(200)
    // Advance past the hold's deadline, then recall the batch. Both triggers now apply.
    h.setNow(new Date('2026-12-22T11:00:00.000Z'))
    const recalled = await request(h.app).post('/api/inventory/recalls').set(authHeaders(s.owner)).send({ productId: para.productId, batchNo, reason: 'Recall precedence synthetic' })
    expect(recalled.status, JSON.stringify(recalled.body)).toBe(200)
    expect(reservationRow(h, held.body.reservation.id).status).toBe('expired')
    // Recall takes precedence: reserved units go to recalled, not saleable.
    expect(stateQty(h.db, lotId, 'saleable')).toBe(0)
    expect(stateQty(h.db, lotId, 'recalled')).toBe(120)
    expect(stateQty(h.db, lotId, 'reserved')).toBe(0)
    const audits = auditRows(h, 'inventory.reservation.expired', held.body.reservation.id)
    expect(audits).toHaveLength(1)
    expect(JSON.parse(audits[0].after_json)).toMatchObject({ sweepReason: 'lot_recalled', releasedQtyBase: 10 })
  })

  it('preserves an existing hold deadline when re-reserving without expiresAt, and expiry-only edits keep the same quantity', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'cashier'])
    const para = para80(h.db)
    const customer = createCustomer(h.db, { name: 'Synthetic Expiry Preserve Customer' })
    const ready = await createReadyRequest(h, s.cashier, { customerId: customer, productId: para.productId, qtyBase: 8, expiresAt: '2026-12-22T12:00:00.000Z' })
    // Reduce the hold without expiresAt: the deadline (and the 5-unit quantity) must survive.
    const partial = await request(h.app).patch(`/api/customer-requests/${ready.request.id}`).set(authHeaders(s.cashier)).send({ readyQtyBase: 5 })
    expect(partial.status, JSON.stringify(partial.body)).toBe(200)
    let active = requestReservationRows(h, ready.request.id).filter((r) => r.status === 'active')
    expect(active).toHaveLength(1)
    expect(active[0]).toMatchObject({ qty_base: 5, expires_at: '2026-12-22T12:00:00.000Z' })
    // An expiry-only PATCH must not grow the hold back to the requested quantity (8).
    const moved = await request(h.app).patch(`/api/customer-requests/${ready.request.id}`).set(authHeaders(s.cashier)).send({ expiresAt: '2026-12-22T13:00:00.000Z' })
    expect(moved.status, JSON.stringify(moved.body)).toBe(200)
    active = requestReservationRows(h, ready.request.id).filter((r) => r.status === 'active')
    expect(active).toHaveLength(1)
    expect(active[0]).toMatchObject({ qty_base: 5, expires_at: '2026-12-22T13:00:00.000Z' })
    // Explicit null still clears the deadline (only an explicit value changes it).
    const cleared = await request(h.app).patch(`/api/customer-requests/${ready.request.id}`).set(authHeaders(s.cashier)).send({ expiresAt: null })
    expect(cleared.status, JSON.stringify(cleared.body)).toBe(200)
    active = requestReservationRows(h, ready.request.id).filter((r) => r.status === 'active')
    expect(active).toHaveLength(1)
    expect(active[0]).toMatchObject({ qty_base: 5, expires_at: null })
  })

  it('does not auto-link or consume holds when the sale item explicitly selects lots; explicit links plus explicit lots are rejected clearly', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'cashier'])
    const para = para80(h.db)
    const lotId = para.lotIds[0]
    const customer = createCustomer(h.db, { name: 'Synthetic Explicit Lots Customer' })
    const ready = await createReadyRequest(h, s.cashier, { customerId: customer, productId: para.productId, qtyBase: 2, expiresAt: '2026-12-22T12:30:00.000Z' })
    const explicitItem = { productId: para.productId, unitCode: 'tablet', qtyUnits: 5, lots: [{ lotId, qtyBase: 5 }] }
    // Auto-link must skip a product whose item explicitly selected lots: the sale bills saleable stock,
    // the ready request/hold stay untouched (no ALLOCATION_MISMATCH).
    const skip = await request(h.app).post('/api/sales').set(authHeaders(s.cashier)).send({
      idempotencyKey: 'crm02-explicit-lots-skip', customerId: customer, items: [explicitItem], tenders: [{ mode: 'cash', amountPaise: 4000, tenderedPaise: 4000 }],
    })
    expect(skip.status, JSON.stringify(skip.body)).toBe(200)
    expect(saleMoveRows(h, skip.body.sale.id)).toEqual([{ state: 'saleable', qty_delta: -5 }])
    expect(reservationRow(h, ready.reservationIds[0])).toMatchObject({ status: 'active', qty_base: 2 })
    expect(requestRow(h, ready.request.id).status).toBe('ready')
    // Explicit link + explicit lots for the same product is ambiguous: reject with a clear 409, no writes.
    const before = totalMovementCount(h)
    const conflictRes = await request(h.app).post('/api/sales').set(authHeaders(s.cashier)).send({
      idempotencyKey: 'crm02-explicit-lots-conflict', customerId: customer, customerRequestId: ready.request.id, items: [explicitItem],
      tenders: [{ mode: 'cash', amountPaise: 4000, tenderedPaise: 4000 }],
    })
    expect(conflictRes.status).toBe(409)
    expect(conflictRes.body.error.code).toBe('RESERVATION_EXPLICIT_LOT_CONFLICT')
    expect(totalMovementCount(h)).toBe(before)
    expect(reservationRow(h, ready.reservationIds[0])).toMatchObject({ status: 'active', qty_base: 2 })
    expect(requestRow(h, ready.request.id).status).toBe('ready')
  })

  it('releases an elapsed-valid hold back to saleable when its lot has expired by the business date', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'cashier'])
    const para = para80(h.db)
    const lotId = para.lotIds[0]
    const held = await request(h.app).post('/api/reservations').set(authHeaders(s.owner)).send({ lotId, qtyBase: 10, sourceType: 'manual', sourceId: 'lot-expired-sweep', expiresAt: '2026-12-23T12:00:00.000Z' })
    expect(held.status, JSON.stringify(held.body)).toBe(200)
    // Keep the hold's own deadline in the future, but make the lot expired for the business date.
    h.db.prepare("UPDATE lots SET expiry_date = '2026-12-01' WHERE id = ?").run(lotId)
    const sweep = await request(h.app).post('/api/reservations/expire').set(authHeaders(s.owner)).send({ reason: 'Expired lot sweep' })
    expect(sweep.status).toBe(200)
    expect(sweep.body.expiredIds).toContain(held.body.reservation.id)
    expect(stateQty(h.db, lotId, 'saleable')).toBe(120)
    expect(stateQty(h.db, lotId, 'reserved')).toBe(0)
    expect(stateQty(h.db, lotId, 'recalled')).toBe(0)
    const audits = auditRows(h, 'inventory.reservation.expired', held.body.reservation.id)
    expect(audits).toHaveLength(1)
    expect(JSON.parse(audits[0].after_json)).toMatchObject({ sweepReason: 'lot_expired', status: 'expired', releasedQtyBase: 10 })
  })

  it('downgrades customer-request readiness as holds expire (ready -> partially_ready -> waiting) and on manual release', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'cashier'])
    const product = createTestProduct(h.db, {
      sku: 'TEST-RSV-EXPIRY',
      packSizeBase: 10,
      lots: [
        { batch: 'RSV-EXP-A', expiry: '2027-02-28', qty: 5, mrpPaise: 8000, costMicros: 500_000_000 },
        { batch: 'RSV-EXP-B', expiry: '2027-06-30', qty: 10, mrpPaise: 8000, costMicros: 500_000_000 },
      ],
    })
    const lotA = product.lotIds[0]
    const lotB = product.lotIds[1]
    const customer = createCustomer(h.db, { name: 'CRM02 Expiry Customer' })
    const ready = await createReadyRequest(h, s.cashier, { customerId: customer, productId: product.productId, qtyBase: 8, expiresAt: '2026-12-22T10:00:00.000Z' })
    const requestId = ready.request.id
    // FEFO: lot A holds 5, lot B holds 3. Simulate a shorter expiry on lot A's hold only.
    const resA = ready.request.reservations.find((r: any) => r.lotId === lotA)
    const resB = ready.request.reservations.find((r: any) => r.lotId === lotB)
    expect([resA.qtyBase, resB.qtyBase]).toEqual([5, 3])
    h.db.prepare('UPDATE reservations SET expires_at = ? WHERE id = ?').run('2026-12-22T10:00:00.000Z', resA.id)
    h.db.prepare('UPDATE reservations SET expires_at = ? WHERE id = ?').run('2026-12-22T12:00:00.000Z', resB.id)
    expect(stateQty(h.db, lotA, 'reserved')).toBe(5)
    expect(stateQty(h.db, lotB, 'reserved')).toBe(3)

    // 11:00Z: lot A's 5 units expire; 3 remain held on lot B => request downgrades to partially_ready.
    h.setNow(new Date('2026-12-22T11:00:00.000Z'))
    const partial = await request(h.app).get(`/api/customer-requests/${requestId}`).set(authHeaders(s.cashier))
    expect(partial.status).toBe(200)
    expect(partial.body).toMatchObject({ status: 'partially_ready', qtyBase: 8, readyQtyBase: 3, reservationId: resB.id, fulfilledQtyBase: 0, remainingQtyBase: 8 })
    expect(partial.body.reservations.find((r: any) => r.id === resA.id).status).toBe('expired')
    expect(partial.body.reservations.find((r: any) => r.id === resB.id).status).toBe('active')
    expect(stateQty(h.db, lotA, 'saleable')).toBe(5)
    expect(stateQty(h.db, lotA, 'reserved')).toBe(0)
    expect(stateQty(h.db, lotB, 'reserved')).toBe(3)
    const reqAudits = auditRows(h, 'customer_request.reservation_expired', requestId)
    expect(reqAudits).toHaveLength(1)
    expect(JSON.parse(reqAudits[0].before_json)).toMatchObject({ status: 'ready' })
    expect(JSON.parse(reqAudits[0].after_json)).toMatchObject({ status: 'partially_ready', readyQtyBase: 3, expiredReservationIds: [resA.id] })

    // 13:00Z: the remaining 3 expire => waiting, no active hold, reservationId cleared.
    h.setNow(new Date('2026-12-22T13:00:00.000Z'))
    const waiting = await request(h.app).get(`/api/customer-requests/${requestId}`).set(authHeaders(s.cashier))
    expect(waiting.body).toMatchObject({ status: 'waiting', readyQtyBase: 0, reservationId: null, fulfilledQtyBase: 0, remainingQtyBase: 8 })
    expect(stateQty(h.db, lotB, 'reserved')).toBe(0)
    expect(stateQty(h.db, lotB, 'saleable')).toBe(10)
    expect(auditRows(h, 'customer_request.reservation_expired', requestId)).toHaveLength(2)
    // Repeated reads are idempotent.
    const before = totalMovementCount(h)
    await request(h.app).get(`/api/customer-requests/${requestId}`).set(authHeaders(s.cashier))
    expect(totalMovementCount(h)).toBe(before)
    expect(auditRows(h, 'customer_request.reservation_expired', requestId)).toHaveLength(2)

    // Manual release of a customer-request hold also reconciles readiness (ready -> waiting).
    const second = await createReadyRequest(h, s.cashier, { customerId: customer, productId: product.productId, qtyBase: 4 })
    expect(second.request.status).toBe('ready')
    const holdId = second.request.reservations.find((r: any) => r.status === 'active').id
    const released = await request(h.app).post(`/api/reservations/${holdId}/release`).set(authHeaders(s.owner)).send({ reason: 'counter released hold' })
    expect(released.status).toBe(200)
    const afterRelease = await request(h.app).get(`/api/customer-requests/${second.request.id}`).set(authHeaders(s.cashier))
    expect(afterRelease.body).toMatchObject({ status: 'waiting', readyQtyBase: 0, reservationId: null })
    expect(stateQty(h.db, lotB, 'saleable')).toBe(10)
    expect(stateQty(h.db, lotB, 'reserved')).toBe(0)
    const releaseAudit = auditRows(h, 'customer_request.reservation_released', second.request.id)
    expect(releaseAudit).toHaveLength(1)
    expect(JSON.parse(releaseAudit[0].after_json)).toMatchObject({ status: 'waiting', readyQtyBase: 0, releasedReservationId: holdId })
  })
})

describe('CRM-02 consume-on-sale', () => {
  it('consumes all reserved units for a request-linked sale, completes the request and fulfils the shortage; retry never double-consumes', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'cashier'])
    const para = para80(h.db)
    const lotId = para.lotIds[0]
    const customer = createCustomer(h.db, { name: 'CRM02 Full Customer' })
    const ready = await createReadyRequest(h, s.cashier, { customerId: customer, productId: para.productId, qtyBase: 5 })
    const requestId = ready.request.id
    const reservationId = ready.reservationIds[0]
    expect(requestRow(h, requestId)).toMatchObject({ status: 'ready', reservation_id: reservationId })
    expect(stateQty(h.db, lotId, 'saleable')).toBe(115)
    expect(stateQty(h.db, lotId, 'reserved')).toBe(5)

    // Quote preview reports the reservation slice without consuming it.
    const quote = await request(h.app)
      .post('/api/sales/quote')
      .set(authHeaders(s.cashier))
      .send({ customerId: customer, customerRequestId: requestId, items: [{ productId: para.productId, unitCode: 'tablet', qtyUnits: 5 }] })
    expect(quote.status).toBe(200)
    expect(quote.body.reservation).toMatchObject({ linkedRequestId: requestId, reservedQtyBase: 5 })
    expect(quote.body.lines[0]).toMatchObject({ qtyBase: 5, reservationQtyBase: 5 })
    expect(quote.body.lines[0].lots).toEqual([expect.objectContaining({ lotId, qtyBase: 5, state: 'reserved' })])
    expect(stateQty(h.db, lotId, 'reserved')).toBe(5)

    const body = saleBody(para.productId, 5, { idempotencyKey: 'crm02-full-1', customerId: customer, customerRequestId: requestId })
    const sale = await request(h.app).post('/api/sales').set(authHeaders(s.cashier)).send(body)
    expect(sale.status).toBe(200)
    const saleId = sale.body.sale.id as string
    expect(sale.body.sale).toMatchObject({ customer_id: customer, customer_request_id: requestId, status: 'posted', total_paise: 4000 })
    // Stock left the reserved state; no saleable movement was written for this sale.
    expect(stateQty(h.db, lotId, 'saleable')).toBe(115)
    expect(stateQty(h.db, lotId, 'reserved')).toBe(0)
    expect(saleMoveRows(h, saleId)).toEqual([{ state: 'reserved', qty_delta: -5 }])
    // Reservation row is consumed and linked to the sale.
    expect(reservationRow(h, reservationId)).toMatchObject({ status: 'consumed', qty_base: 5, consumed_sale_id: saleId, released_at: null })
    expect(reservationRow(h, reservationId).consumed_at).toBeTruthy()
    // Request completed with the sale link; shortage fulfilled; fulfilment derived as 5/5.
    const req = await request(h.app).get(`/api/customer-requests/${requestId}`).set(authHeaders(s.cashier))
    expect(req.body).toMatchObject({
      status: 'completed', completedSaleId: saleId, readyQtyBase: 0, fulfilledQtyBase: 5, remainingQtyBase: 0,
      shortageStatus: 'fulfilled', sale: { id: saleId, totalPaise: 4000, status: 'posted' },
    })
    // Audit trail: reservation consumed, customer request completed, shortage fulfilled, sale linked.
    expect(auditRows(h, 'inventory.reservation.consumed', reservationId)).toHaveLength(1)
    expect(JSON.parse(auditRows(h, 'inventory.reservation.consumed', reservationId)[0].after_json)).toMatchObject({ consumedQtyBase: 5, saleId, consumedSaleId: saleId })
    const completedAudits = auditRows(h, 'customer_request.completed', requestId)
    expect(completedAudits).toHaveLength(1)
    expect(JSON.parse(completedAudits[0].after_json)).toMatchObject({ status: 'completed', saleId, completedSaleId: saleId, fulfilledQtyBase: 5, remainingQtyBase: 0 })
    expect(auditRows(h, 'shortage.fulfilled')).toHaveLength(1)
    expect(saleAuditMeta(h, saleId)).toMatchObject({ customerRequestId: requestId })
    expect(saleAuditMeta(h, saleId).reservationConsumption).toEqual([expect.objectContaining({ sourceReservationId: reservationId, consumedQtyBase: 5, saleId, status: 'consumed' })])

    // Idempotent retry with the same key returns the original sale and changes nothing.
    const movementsBefore = totalMovementCount(h)
    const retry = await request(h.app).post('/api/sales').set(authHeaders(s.cashier)).send(body)
    expect(retry.status).toBe(200)
    expect(retry.body.sale.id).toBe(saleId)
    expect(totalMovementCount(h)).toBe(movementsBefore)
    expect((h.db.prepare("SELECT COUNT(*) AS c FROM sales WHERE customer_request_id = ?").get(requestId) as { c: number }).c).toBe(1)
    expect(auditRows(h, 'inventory.reservation.consumed')).toHaveLength(1)
    expect(auditRows(h, 'customer_request.completed', requestId)).toHaveLength(1)
    expect(requestReservationRows(h, requestId).filter((r) => r.status === 'consumed')).toHaveLength(1)

    // A new key must not create a second linked sale for the completed request.
    const replay = await request(h.app).post('/api/sales').set(authHeaders(s.cashier)).send(saleBody(para.productId, 5, { idempotencyKey: 'crm02-full-2', customerId: customer, customerRequestId: requestId }))
    expect(replay.status).toBe(409)
    expect(replay.body.error.code).toBe('REQUEST_ALREADY_COMPLETED')
    expect((h.db.prepare('SELECT COUNT(*) AS c FROM sales').get() as { c: number }).c).toBe(1)
    expect(stateQty(h.db, lotId, 'reserved')).toBe(0)
    expect(stateQty(h.db, lotId, 'saleable')).toBe(115)

    // Manual completion link is idempotent on the same already-completed sale and adds no movement/audit.
    const complete = await request(h.app).post(`/api/customer-requests/${requestId}/complete`).set(authHeaders(s.cashier)).send({ saleId })
    expect(complete.status).toBe(200)
    expect(complete.body.duplicate).toBe(true)
    expect(totalMovementCount(h)).toBe(movementsBefore)
    expect(auditRows(h, 'customer_request.completed', requestId)).toHaveLength(1)
  })

  it('partially consumes a hold for the sold quantity, keeps the remainder active, then completes on the next sale', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'cashier'])
    const para = para80(h.db)
    const lotId = para.lotIds[0]
    const customer = createCustomer(h.db, { name: 'CRM02 Partial Customer' })
    const ready = await createReadyRequest(h, s.cashier, { customerId: customer, productId: para.productId, qtyBase: 5 })
    const requestId = ready.request.id
    const originalReservationId = ready.reservationIds[0]

    // Sell 3 of the 5 held units: split the reservation row into active(2) + consumed(3).
    const first = await request(h.app).post('/api/sales').set(authHeaders(s.cashier)).send(saleBody(para.productId, 3, { idempotencyKey: 'crm02-part-1', customerId: customer, customerRequestId: requestId }))
    expect(first.status).toBe(200)
    const firstSaleId = first.body.sale.id as string
    expect(first.body.sale).toMatchObject({ customer_request_id: requestId, total_paise: 2400 })
    expect(stateQty(h.db, lotId, 'reserved')).toBe(2)
    expect(stateQty(h.db, lotId, 'saleable')).toBe(115)
    expect(saleMoveRows(h, firstSaleId)).toEqual([{ state: 'reserved', qty_delta: -3 }])
    const rowsAfterFirst = requestReservationRows(h, requestId)
    expect(rowsAfterFirst).toHaveLength(2)
    const activeRow = rowsAfterFirst.find((r) => r.status === 'active')
    const consumedRow = rowsAfterFirst.find((r) => r.status === 'consumed')
    expect(activeRow).toMatchObject({ id: originalReservationId, qty_base: 2, consumed_sale_id: null })
    expect(consumedRow).toMatchObject({ qty_base: 3, consumed_sale_id: firstSaleId, source_type: 'customer_request', source_id: requestId })
    expect(auditRows(h, 'inventory.reservation.consumed', consumedRow.id)).toHaveLength(1)
    // Request is partially ready; fulfilment/remaining are derived and no premature completion audit exists.
    const partial = await request(h.app).get(`/api/customer-requests/${requestId}`).set(authHeaders(s.cashier))
    expect(partial.body).toMatchObject({
      status: 'partially_ready', readyQtyBase: 2, fulfilledQtyBase: 3, remainingQtyBase: 2,
      completedSaleId: null, sale: null, reservationId: originalReservationId, shortageStatus: 'open',
    })
    expect(auditRows(h, 'customer_request.reservation_consumed', requestId)).toHaveLength(1)
    expect(auditRows(h, 'customer_request.completed', requestId)).toHaveLength(0)

    // Sell the remaining 2: the active remainder is consumed, request completes linked to this sale.
    const second = await request(h.app).post('/api/sales').set(authHeaders(s.cashier)).send(saleBody(para.productId, 2, { idempotencyKey: 'crm02-part-2', customerId: customer, customerRequestId: requestId }))
    expect(second.status).toBe(200)
    const secondSaleId = second.body.sale.id as string
    expect(second.body.sale.customer_request_id).toBe(requestId)
    expect(stateQty(h.db, lotId, 'reserved')).toBe(0)
    expect(stateQty(h.db, lotId, 'saleable')).toBe(115)
    expect(saleMoveRows(h, secondSaleId)).toEqual([{ state: 'reserved', qty_delta: -2 }])
    expect(reservationRow(h, originalReservationId)).toMatchObject({ status: 'consumed', qty_base: 2, consumed_sale_id: secondSaleId })
    expect(requestReservationRows(h, requestId).filter((r) => r.status === 'consumed')).toHaveLength(2)
    const final = await request(h.app).get(`/api/customer-requests/${requestId}`).set(authHeaders(s.cashier))
    expect(final.body).toMatchObject({
      status: 'completed', completedSaleId: secondSaleId, readyQtyBase: 0, fulfilledQtyBase: 5, remainingQtyBase: 0,
      shortageStatus: 'fulfilled', sale: { id: secondSaleId, totalPaise: 1600, status: 'posted' },
    })
    expect(auditRows(h, 'customer_request.completed', requestId)).toHaveLength(1)
    expect(auditRows(h, 'inventory.reservation.consumed')).toHaveLength(2)
    // Total units reconcile: 120 opening - 5 sold = 115 on hand, all saleable.
    expect(stateQty(h.db, lotId, 'saleable') + stateQty(h.db, lotId, 'reserved')).toBe(115)
  })

  it('consumes partial quantities across FEFO lots (full first lot, partial second) without losing the remainder', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'cashier'])
    const product = createTestProduct(h.db, {
      sku: 'TEST-RSV-FEFO',
      packSizeBase: 10,
      lots: [
        { batch: 'RSV-FEFO-A', expiry: '2027-02-28', qty: 3, mrpPaise: 8000, costMicros: 500_000_000 },
        { batch: 'RSV-FEFO-B', expiry: '2027-06-30', qty: 10, mrpPaise: 8000, costMicros: 500_000_000 },
      ],
    })
    const lotA = product.lotIds[0]
    const lotB = product.lotIds[1]
    const customer = createCustomer(h.db, { name: 'CRM02 FEFO Customer' })
    const ready = await createReadyRequest(h, s.cashier, { customerId: customer, productId: product.productId, qtyBase: 5 })
    const requestId = ready.request.id
    expect(ready.request.reservations.map((r: any) => [r.lotId, r.qtyBase]).sort()).toEqual([[lotA, 3], [lotB, 2]].sort())
    expect(stateQty(h.db, lotA, 'reserved')).toBe(3)
    expect(stateQty(h.db, lotB, 'reserved')).toBe(2)

    // Sell 4: consume lot A's 3 in full and 1 of lot B's 2; keep the other 1 held.
    const sale = await request(h.app).post('/api/sales').set(authHeaders(s.cashier)).send(saleBody(product.productId, 4, { idempotencyKey: 'crm02-fefo-1', customerId: customer, customerRequestId: requestId }))
    expect(sale.status).toBe(200)
    const saleId = sale.body.sale.id as string
    expect(saleMoveRows(h, saleId)).toEqual([{ state: 'reserved', qty_delta: -3 }, { state: 'reserved', qty_delta: -1 }])
    expect(stateQty(h.db, lotA, 'reserved')).toBe(0)
    expect(stateQty(h.db, lotB, 'reserved')).toBe(1)
    expect(stateQty(h.db, lotA, 'saleable')).toBe(0)
    expect(stateQty(h.db, lotB, 'saleable')).toBe(8)
    const rows = requestReservationRows(h, requestId)
    expect(rows.filter((r) => r.status === 'consumed').map((r) => [r.lot_id, r.qty_base, r.consumed_sale_id])).toEqual(
      expect.arrayContaining([[lotA, 3, saleId], [lotB, 1, saleId]]),
    )
    const active = rows.filter((r) => r.status === 'active')
    expect(active).toHaveLength(1)
    expect(active[0]).toMatchObject({ lot_id: lotB, qty_base: 1 })
    const partial = await request(h.app).get(`/api/customer-requests/${requestId}`).set(authHeaders(s.cashier))
    expect(partial.body).toMatchObject({ status: 'partially_ready', readyQtyBase: 1, fulfilledQtyBase: 4, remainingQtyBase: 1 })

    // Sell the last held unit: completes the request.
    const last = await request(h.app).post('/api/sales').set(authHeaders(s.cashier)).send(saleBody(product.productId, 1, { idempotencyKey: 'crm02-fefo-2', customerId: customer, customerRequestId: requestId }))
    expect(last.status).toBe(200)
    expect(saleMoveRows(h, last.body.sale.id)).toEqual([{ state: 'reserved', qty_delta: -1 }])
    expect(stateQty(h.db, lotB, 'reserved')).toBe(0)
    expect(stateQty(h.db, lotB, 'saleable')).toBe(8)
    const final = await request(h.app).get(`/api/customer-requests/${requestId}`).set(authHeaders(s.cashier))
    expect(final.body).toMatchObject({ status: 'completed', fulfilledQtyBase: 5, readyQtyBase: 0, completedSaleId: last.body.sale.id })
    // 3 + 10 opening - 5 sold = 8 on hand, all saleable, no negative/leftover reserved.
    expect(stateQty(h.db, lotA, 'saleable') + stateQty(h.db, lotA, 'reserved') + stateQty(h.db, lotB, 'saleable') + stateQty(h.db, lotB, 'reserved')).toBe(8)
  })

  it('never consumes an expired hold: the sale-triggered sweep releases it to saleable and the sale bills from stock instead', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'cashier'])
    const para = para80(h.db)
    const lotId = para.lotIds[0]
    const customer = createCustomer(h.db, { name: 'CRM02 Expired Hold Customer' })
    // Expiring request hold (5) + expiring generic customer hold (2), both due 10:00Z.
    const ready = await createReadyRequest(h, s.cashier, { customerId: customer, productId: para.productId, qtyBase: 5, expiresAt: '2026-12-22T10:00:00.000Z' })
    const requestId = ready.request.id
    const generic = await request(h.app).post('/api/reservations').set(authHeaders(s.owner)).send({ lotId, qtyBase: 2, sourceType: 'customer', sourceId: customer, expiresAt: '2026-12-22T10:00:00.000Z' })
    expect(generic.status).toBe(200)
    expect(stateQty(h.db, lotId, 'reserved')).toBe(7)
    expect(stateQty(h.db, lotId, 'saleable')).toBe(113)

    h.setNow(new Date('2026-12-22T11:00:00.000Z'))
    // No prior read/quote: the sale commit performs the sweep, then bills 5 from saleable stock.
    const sale = await request(h.app).post('/api/sales').set(authHeaders(s.cashier)).send(saleBody(para.productId, 5, { idempotencyKey: 'crm02-expired-1', customerId: customer, customerRequestId: requestId }))
    expect(sale.status).toBe(200)
    const saleId = sale.body.sale.id as string
    expect(sale.body.sale).toMatchObject({ customer_request_id: requestId, total_paise: 4000 })
    // Reservation was expired, not consumed; stock outflow came from saleable (no reserved-state sale row).
    expect(reservationRow(h, ready.reservationIds[0])).toMatchObject({ status: 'expired', consumed_at: null, consumed_sale_id: null })
    expect(reservationRow(h, generic.body.reservation.id)).toMatchObject({ status: 'expired', consumed_at: null, consumed_sale_id: null })
    expect(saleMoveRows(h, saleId)).toEqual([{ state: 'saleable', qty_delta: -5 }])
    expect(stateQty(h.db, lotId, 'reserved')).toBe(0)
    expect(stateQty(h.db, lotId, 'saleable')).toBe(115)
    // The request held nothing at sale time (downgraded ready -> waiting by the sweep) and is completed by the sale.
    const req = await request(h.app).get(`/api/customer-requests/${requestId}`).set(authHeaders(s.cashier))
    expect(req.body).toMatchObject({ status: 'completed', completedSaleId: saleId, fulfilledQtyBase: 5, readyQtyBase: 0 })
    expect(auditRows(h, 'inventory.reservation.expired')).toHaveLength(2)
    expect(auditRows(h, 'inventory.reservation.consumed')).toHaveLength(0)
    expect(auditRows(h, 'customer_request.reservation_expired', requestId)).toHaveLength(1)
    expect(JSON.parse(auditRows(h, 'customer_request.reservation_expired', requestId)[0].after_json)).toMatchObject({ status: 'waiting' })
    expect(auditRows(h, 'customer_request.completed', requestId)).toHaveLength(1)
  })

  it('auto-consumes generic customer holds on a customer sale (partial then full) and leaves other customers’ holds untouched', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'cashier'])
    const para = para80(h.db)
    const lotId = para.lotIds[0]
    const customerA = createCustomer(h.db, { name: 'CRM02 Hold Customer A' })
    const customerB = createCustomer(h.db, { name: 'CRM02 Hold Customer B' })
    const hold = await request(h.app).post('/api/reservations').set(authHeaders(s.owner)).send({ lotId, qtyBase: 4, sourceType: 'customer', sourceId: customerA, expiresAt: '2026-12-22T12:00:00.000Z' })
    expect(hold.status).toBe(200)
    const holdId = hold.body.reservation.id as string
    expect(stateQty(h.db, lotId, 'reserved')).toBe(4)
    expect(stateQty(h.db, lotId, 'saleable')).toBe(116)

    // Customer A buys 2: the generic hold is matched by customer, partially consumed (remainder stays active).
    const first = await request(h.app).post('/api/sales').set(authHeaders(s.cashier)).send(saleBody(para.productId, 2, { idempotencyKey: 'crm02-hold-1', customerId: customerA }))
    expect(first.status).toBe(200)
    expect(first.body.sale).toMatchObject({ customer_id: customerA, customer_request_id: null })
    expect(stateQty(h.db, lotId, 'reserved')).toBe(2)
    expect(saleMoveRows(h, first.body.sale.id)).toEqual([{ state: 'reserved', qty_delta: -2 }])
    expect(reservationRow(h, holdId)).toMatchObject({ status: 'active', qty_base: 2, consumed_sale_id: null })
    expect(requestReservationRows(h, 'nope')).toEqual([])
    const consumed = h.db.prepare("SELECT * FROM reservations WHERE source_type = 'customer' AND source_id = ? AND status = 'consumed'").all(customerA) as any[]
    expect(consumed).toHaveLength(1)
    expect(consumed[0]).toMatchObject({ qty_base: 2, consumed_sale_id: first.body.sale.id })

    // Retry is idempotent: no second consumption.
    const retry = await request(h.app).post('/api/sales').set(authHeaders(s.cashier)).send(saleBody(para.productId, 2, { idempotencyKey: 'crm02-hold-1', customerId: customerA }))
    expect(retry.status).toBe(200)
    expect(retry.body.sale.id).toBe(first.body.sale.id)
    expect(stateQty(h.db, lotId, 'reserved')).toBe(2)
    expect((h.db.prepare("SELECT COUNT(*) AS c FROM reservations WHERE source_type = 'customer' AND source_id = ? AND status = 'consumed'").get(customerA) as { c: number }).c).toBe(1)

    // Customer B buying 1 does not touch customer A's remaining hold; it bills from saleable.
    const other = await request(h.app).post('/api/sales').set(authHeaders(s.cashier)).send(saleBody(para.productId, 1, { idempotencyKey: 'crm02-hold-other', customerId: customerB }))
    expect(other.status).toBe(200)
    expect(saleMoveRows(h, other.body.sale.id)).toEqual([{ state: 'saleable', qty_delta: -1 }])
    expect(stateQty(h.db, lotId, 'reserved')).toBe(2)
    expect(stateQty(h.db, lotId, 'saleable')).toBe(115)

    // Customer A buys the remaining 2: the hold is fully consumed.
    const second = await request(h.app).post('/api/sales').set(authHeaders(s.cashier)).send(saleBody(para.productId, 2, { idempotencyKey: 'crm02-hold-2', customerId: customerA }))
    expect(second.status).toBe(200)
    expect(saleMoveRows(h, second.body.sale.id)).toEqual([{ state: 'reserved', qty_delta: -2 }])
    expect(stateQty(h.db, lotId, 'reserved')).toBe(0)
    expect(stateQty(h.db, lotId, 'saleable')).toBe(115)
    expect(reservationRow(h, holdId)).toMatchObject({ status: 'consumed', qty_base: 2, consumed_sale_id: second.body.sale.id })
    expect(auditRows(h, 'inventory.reservation.consumed')).toHaveLength(2)
    // Generic holds never create customer-request or shortage events.
    expect(auditRows(h, 'customer_request.completed')).toHaveLength(0)
  })

  it('consumes manual holds only via explicit reservationIds (never by customer auto-match), with product/active validation', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'cashier'])
    const para = para80(h.db)
    const lotId = para.lotIds[0]
    const other = para80(h.db, 'TEST-RSV-OTHER')
    const hold = await request(h.app).post('/api/reservations').set(authHeaders(s.owner)).send({ lotId, qtyBase: 3, sourceType: 'manual', sourceId: 'manual-hold-1' })
    expect(hold.status).toBe(200)
    const holdId = hold.body.reservation.id as string
    expect(stateQty(h.db, lotId, 'reserved')).toBe(3)
    expect(stateQty(h.db, lotId, 'saleable')).toBe(117)

    // A plain cash sale does not consume ANONYMOUS manual holds; it bills saleable.
    const plain = await request(h.app).post('/api/sales').set(authHeaders(s.cashier)).send(saleBody(para.productId, 1, { idempotencyKey: 'crm02-manual-plain' }))
    expect(plain.status).toBe(200)
    expect(saleMoveRows(h, plain.body.sale.id)).toEqual([{ state: 'saleable', qty_delta: -1 }])
    expect(stateQty(h.db, lotId, 'reserved')).toBe(3)

    // Explicit selection consumes 2 of the 3 held units.
    const explicit = await request(h.app).post('/api/sales').set(authHeaders(s.cashier)).send(saleBody(para.productId, 2, { idempotencyKey: 'crm02-manual-explicit', reservationIds: [holdId] }))
    expect(explicit.status).toBe(200)
    expect(saleMoveRows(h, explicit.body.sale.id)).toEqual([{ state: 'reserved', qty_delta: -2 }])
    expect(stateQty(h.db, lotId, 'reserved')).toBe(1)
    expect(stateQty(h.db, lotId, 'saleable')).toBe(116)
    expect(reservationRow(h, holdId)).toMatchObject({ status: 'active', qty_base: 1 })
    expect((h.db.prepare("SELECT * FROM reservations WHERE source_type = 'manual' AND status = 'consumed'").all() as any[])[0]).toMatchObject({ qty_base: 2, consumed_sale_id: explicit.body.sale.id })

    // Wrong product with an explicit hold id is rejected without touching stock.
    const wrongProduct = await request(h.app).post('/api/sales').set(authHeaders(s.cashier)).send(saleBody(other.productId, 1, { idempotencyKey: 'crm02-manual-wrong-product', reservationIds: [holdId] }))
    expect(wrongProduct.status).toBe(409)
    expect(wrongProduct.body.error.code).toBe('RESERVATION_PRODUCT_MISMATCH')
    expect(stateQty(h.db, lotId, 'reserved')).toBe(1)
    // Unknown / inactive reservation ids are rejected.
    const unknown = await request(h.app).post('/api/sales').set(authHeaders(s.cashier)).send(saleBody(para.productId, 1, { idempotencyKey: 'crm02-manual-unknown', reservationIds: ['missing-reservation'] }))
    expect(unknown.status).toBe(409)
    expect(unknown.body.error.code).toBe('RESERVATION_NOT_FOUND')
    const consumedId = (h.db.prepare("SELECT id FROM reservations WHERE source_type = 'manual' AND status = 'consumed'").get() as { id: string }).id
    const inactive = await request(h.app).post('/api/sales').set(authHeaders(s.cashier)).send(saleBody(para.productId, 1, { idempotencyKey: 'crm02-manual-inactive', reservationIds: [consumedId] }))
    expect(inactive.status).toBe(409)
    expect(inactive.body.error.code).toBe('RESERVATION_NOT_ACTIVE')
    expect(stateQty(h.db, lotId, 'reserved')).toBe(1)

    // An explicit customer-request reservation without customerRequestId auto-binds its request and completes it.
    const customer = createCustomer(h.db, { name: 'CRM02 Explicit Request Customer' })
    const ready = await createReadyRequest(h, s.cashier, { customerId: customer, productId: para.productId, qtyBase: 2 })
    const requestId = ready.request.id
    const byReservationId = await request(h.app)
      .post('/api/sales')
      .set(authHeaders(s.cashier))
      .send(saleBody(para.productId, 2, { idempotencyKey: 'crm02-explicit-request', customerId: customer, reservationIds: [ready.reservationIds[0]] }))
    expect(byReservationId.status).toBe(200)
    expect(byReservationId.body.sale.customer_request_id).toBe(requestId)
    const linked = await request(h.app).get(`/api/customer-requests/${requestId}`).set(authHeaders(s.cashier))
    expect(linked.body).toMatchObject({ status: 'completed', completedSaleId: byReservationId.body.sale.id, fulfilledQtyBase: 2 })
  })

  it('auto-links the single ready request for a customer+product, but leaves ambiguous multiple requests untouched until one is named', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'cashier'])
    const para = para80(h.db)
    const lotId = para.lotIds[0]
    const customer = createCustomer(h.db, { name: 'CRM02 AutoLink Customer' })
    const r1 = await createReadyRequest(h, s.cashier, { customerId: customer, productId: para.productId, qtyBase: 2 })
    const r2 = await createReadyRequest(h, s.cashier, { customerId: customer, productId: para.productId, qtyBase: 3 })
    expect(stateQty(h.db, lotId, 'reserved')).toBe(5)

    // Two ready requests for the same customer+product => ambiguous: a customerId-only sale does not consume either.
    const ambiguous = await request(h.app).post('/api/sales').set(authHeaders(s.cashier)).send(saleBody(para.productId, 1, { idempotencyKey: 'crm02-auto-ambiguous', customerId: customer }))
    expect(ambiguous.status).toBe(200)
    expect(ambiguous.body.sale.customer_request_id).toBeNull()
    expect(saleMoveRows(h, ambiguous.body.sale.id)).toEqual([{ state: 'saleable', qty_delta: -1 }])
    expect(stateQty(h.db, lotId, 'reserved')).toBe(5)
    expect(requestRow(h, r1.request.id).status).toBe('ready')
    expect(requestRow(h, r2.request.id).status).toBe('ready')

    // Naming one request consumes only that request's hold and completes only it.
    const named = await request(h.app).post('/api/sales').set(authHeaders(s.cashier)).send(saleBody(para.productId, 2, { idempotencyKey: 'crm02-auto-named', customerId: customer, customerRequestId: r1.request.id }))
    expect(named.status).toBe(200)
    expect(named.body.sale.customer_request_id).toBe(r1.request.id)
    expect(stateQty(h.db, lotId, 'reserved')).toBe(3)
    expect(requestRow(h, r1.request.id).status).toBe('completed')
    expect(requestRow(h, r1.request.id).completed_sale_id).toBe(named.body.sale.id)
    expect(requestRow(h, r2.request.id).status).toBe('ready')

    // A different customer with exactly one ready request is auto-linked by customerId alone.
    const customerB = createCustomer(h.db, { name: 'CRM02 AutoLink Customer B' })
    const rB = await createReadyRequest(h, s.cashier, { customerId: customerB, productId: para.productId, qtyBase: 2 })
    expect(stateQty(h.db, lotId, 'reserved')).toBe(5)
    const auto = await request(h.app).post('/api/sales').set(authHeaders(s.cashier)).send(saleBody(para.productId, 2, { idempotencyKey: 'crm02-auto-single', customerId: customerB }))
    expect(auto.status).toBe(200)
    expect(auto.body.sale.customer_request_id).toBe(rB.request.id)
    expect(saleMoveRows(h, auto.body.sale.id)).toEqual([{ state: 'reserved', qty_delta: -2 }])
    expect(requestRow(h, rB.request.id)).toMatchObject({ status: 'completed', completed_sale_id: auto.body.sale.id })
    expect(stateQty(h.db, lotId, 'reserved')).toBe(3) // r2's hold is untouched
  })

  it('rejects invalid request links (unknown, wrong product/customer, cancelled, completed) and insufficient stock without partial writes', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'cashier'])
    const para = para80(h.db)
    const other = para80(h.db, 'TEST-RSV-LINK-OTHER')
    const lotId = para.lotIds[0]
    const customerA = createCustomer(h.db, { name: 'CRM02 Validation A' })
    const customerB = createCustomer(h.db, { name: 'CRM02 Validation B' })

    // Unknown request.
    const unknown = await request(h.app).post('/api/sales').set(authHeaders(s.cashier)).send(saleBody(para.productId, 1, { idempotencyKey: 'crm02-val-unknown', customerId: customerA, customerRequestId: 'missing-request' }))
    expect(unknown.status).toBe(404)
    // Request for a different product.
    const otherRequest = await createReadyRequest(h, s.cashier, { customerId: customerA, productId: other.productId, qtyBase: 1 })
    const wrongProduct = await request(h.app).post('/api/sales').set(authHeaders(s.cashier)).send(saleBody(para.productId, 1, { idempotencyKey: 'crm02-val-product', customerId: customerA, customerRequestId: otherRequest.request.id }))
    expect(wrongProduct.status).toBe(409)
    expect(wrongProduct.body.error.code).toBe('SALE_PRODUCT_MISMATCH')
    // Request belongs to another customer (or the sale is anonymous).
    const reqA = await createReadyRequest(h, s.cashier, { customerId: customerA, productId: para.productId, qtyBase: 2 })
    const wrongCustomer = await request(h.app).post('/api/sales').set(authHeaders(s.cashier)).send(saleBody(para.productId, 2, { idempotencyKey: 'crm02-val-customer', customerId: customerB, customerRequestId: reqA.request.id }))
    expect(wrongCustomer.status).toBe(409)
    expect(wrongCustomer.body.error.code).toBe('SALE_CUSTOMER_MISMATCH')
    const anonymous = await request(h.app).post('/api/sales').set(authHeaders(s.cashier)).send(saleBody(para.productId, 2, { idempotencyKey: 'crm02-val-anon', customerRequestId: reqA.request.id }))
    expect(anonymous.status).toBe(409)
    expect(anonymous.body.error.code).toBe('SALE_CUSTOMER_MISMATCH')
    // Cancelled request cannot be linked.
    const cancelledReq = await request(h.app).post('/api/customer-requests').set(authHeaders(s.cashier)).send({ customerId: customerA, productId: para.productId, qtyBase: 1, createShortage: false })
    await request(h.app).post(`/api/customer-requests/${cancelledReq.body.id}/cancel`).set(authHeaders(s.cashier)).send({})
    const cancelled = await request(h.app).post('/api/sales').set(authHeaders(s.cashier)).send(saleBody(para.productId, 1, { idempotencyKey: 'crm02-val-cancelled', customerId: customerA, customerRequestId: cancelledReq.body.id }))
    expect(cancelled.status).toBe(409)
    expect(cancelled.body.error.code).toBe('REQUEST_CANCELLED')
    // Nothing above wrote a sale, movement or consumed a hold.
    expect((h.db.prepare('SELECT COUNT(*) AS c FROM sales').get() as { c: number }).c).toBe(0)
    expect(auditRows(h, 'inventory.reservation.consumed')).toHaveLength(0)
    expect(stateQty(h.db, lotId, 'reserved')).toBe(2) // only reqA's hold
    expect(stateQty(h.db, other.lotIds[0], 'reserved')).toBe(1) // otherRequest's hold

    // Insufficient stock: a 2-unit hold on a 2-unit lot cannot back a 3-unit request-linked sale.
    const tiny = createTestProduct(h.db, { sku: 'TEST-RSV-TINY', packSizeBase: 10, lots: [{ batch: 'TINY-A', expiry: '2027-06-30', qty: 2, mrpPaise: 8000, costMicros: 500_000_000 }] })
    const tinyLot = tiny.lotIds[0]
    const tinyCustomer = createCustomer(h.db, { name: 'CRM02 Tiny Customer' })
    const tinyReady = await createReadyRequest(h, s.cashier, { customerId: tinyCustomer, productId: tiny.productId, qtyBase: 2 })
    expect(stateQty(h.db, tinyLot, 'reserved')).toBe(2)
    expect(stateQty(h.db, tinyLot, 'saleable')).toBe(0)
    const movementsBefore = totalMovementCount(h)
    const tooMany = await request(h.app).post('/api/sales').set(authHeaders(s.cashier)).send(saleBody(tiny.productId, 3, { idempotencyKey: 'crm02-val-tiny', customerId: tinyCustomer, customerRequestId: tinyReady.request.id }))
    expect(tooMany.status).toBe(409)
    expect(tooMany.body.error.code).toBe('INSUFFICIENT_STOCK')
    expect(totalMovementCount(h)).toBe(movementsBefore)
    expect(stateQty(h.db, tinyLot, 'reserved')).toBe(2)
    expect(stateQty(h.db, tinyLot, 'saleable')).toBe(0)
    expect(reservationRow(h, tinyReady.reservationIds[0])).toMatchObject({ status: 'active', qty_base: 2, consumed_sale_id: null })
    expect(requestRow(h, tinyReady.request.id)).toMatchObject({ status: 'ready', completed_sale_id: null })
    expect(auditRows(h, 'inventory.reservation.consumed')).toHaveLength(0)
  })

  it('rolls back the whole sale (ledger outflow, reservation consumption, request state, audit) when a late write fails, then succeeds on retry', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'cashier'])
    const para = para80(h.db)
    const lotId = para.lotIds[0]
    const customer = createCustomer(h.db, { name: 'CRM02 Rollback Customer' })
    const ready = await createReadyRequest(h, s.cashier, { customerId: customer, productId: para.productId, qtyBase: 5 })
    const requestId = ready.request.id
    const reservationId = ready.reservationIds[0]
    const movementsBefore = totalMovementCount(h)
    const auditBefore = (h.db.prepare('SELECT COUNT(*) AS c FROM audit_events').get() as { c: number }).c

    // Inject a failure AFTER the contract/ledger/reservation writes: the sale.posted audit insert aborts.
    h.db.exec("CREATE TRIGGER test_fail_sale_audit BEFORE INSERT ON audit_events WHEN NEW.action = 'sale.posted' BEGIN SELECT RAISE(ABORT, 'injected sale failure'); END;")
    const body = saleBody(para.productId, 5, { idempotencyKey: 'crm02-rollback-1', customerId: customer, customerRequestId: requestId })
    try {
      const failed = await request(h.app).post('/api/sales').set(authHeaders(s.cashier)).send(body)
      expect(failed.status).toBe(500)
      expect(failed.body.error.code).toBe('INTERNAL_ERROR')
    } finally {
      h.db.exec('DROP TRIGGER test_fail_sale_audit')
    }
    // Everything rolled back together: no sale, no ledger movement, no consumed reservation, request still ready.
    expect((h.db.prepare('SELECT COUNT(*) AS c FROM sales').get() as { c: number }).c).toBe(0)
    expect(totalMovementCount(h)).toBe(movementsBefore)
    expect(stateQty(h.db, lotId, 'reserved')).toBe(5)
    expect(stateQty(h.db, lotId, 'saleable')).toBe(115)
    expect(reservationRow(h, reservationId)).toMatchObject({ status: 'active', qty_base: 5, consumed_sale_id: null })
    expect(requestReservationRows(h, requestId)).toHaveLength(1)
    expect(requestRow(h, requestId)).toMatchObject({ status: 'ready', completed_sale_id: null, reservation_id: reservationId })
    expect(auditRows(h, 'inventory.reservation.consumed')).toHaveLength(0)
    expect(auditRows(h, 'customer_request.completed', requestId)).toHaveLength(0)
    expect((h.db.prepare('SELECT COUNT(*) AS c FROM idempotency_keys').get() as { c: number }).c).toBe(0)
    // The rollback restored the audit table (only the pre-existing rows remain).
    expect((h.db.prepare('SELECT COUNT(*) AS c FROM audit_events').get() as { c: number }).c).toBe(auditBefore)

    // Same idempotency key now succeeds once the injected failure is gone.
    const retry = await request(h.app).post('/api/sales').set(authHeaders(s.cashier)).send(body)
    expect(retry.status).toBe(200)
    const saleId = retry.body.sale.id as string
    expect(saleMoveRows(h, saleId)).toEqual([{ state: 'reserved', qty_delta: -5 }])
    expect(stateQty(h.db, lotId, 'reserved')).toBe(0)
    expect(stateQty(h.db, lotId, 'saleable')).toBe(115)
    expect(reservationRow(h, reservationId)).toMatchObject({ status: 'consumed', consumed_sale_id: saleId })
    expect(requestRow(h, requestId)).toMatchObject({ status: 'completed', completed_sale_id: saleId })
    expect((h.db.prepare('SELECT COUNT(*) AS c FROM sales').get() as { c: number }).c).toBe(1)
  })

  it('serialises concurrent sales for the same request: only one commits, the other is rejected without double consumption', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'cashier'])
    const para = para80(h.db)
    const lotId = para.lotIds[0]
    const customer = createCustomer(h.db, { name: 'CRM02 Race Customer' })
    const ready = await createReadyRequest(h, s.cashier, { customerId: customer, productId: para.productId, qtyBase: 5 })
    const requestId = ready.request.id

    const firstBody = saleBody(para.productId, 5, { idempotencyKey: 'crm02-race-1', customerId: customer, customerRequestId: requestId })
    const secondBody = saleBody(para.productId, 5, { idempotencyKey: 'crm02-race-2', customerId: customer, customerRequestId: requestId })
    const [r1, r2] = await Promise.all([
      request(h.app).post('/api/sales').set(authHeaders(s.cashier)).send(firstBody),
      request(h.app).post('/api/sales').set(authHeaders(s.cashier)).send(secondBody),
    ])
    const statuses = [r1.status, r2.status].sort((a, b) => a - b)
    expect(statuses).toEqual([200, 409])
    const rejected = r1.status === 409 ? r1 : r2
    expect(rejected.body.error.code).toBe('REQUEST_ALREADY_COMPLETED')
    const posted = r1.status === 200 ? r1 : r2
    const saleId = posted.body.sale.id as string
    // Exactly one sale, one reserved-state outflow, one consumed reservation, one completion.
    expect((h.db.prepare('SELECT COUNT(*) AS c FROM sales WHERE customer_request_id = ?').get(requestId) as { c: number }).c).toBe(1)
    expect(saleMoveRows(h, saleId)).toEqual([{ state: 'reserved', qty_delta: -5 }])
    expect(stateQty(h.db, lotId, 'reserved')).toBe(0)
    expect(stateQty(h.db, lotId, 'saleable')).toBe(115)
    expect(requestReservationRows(h, requestId).filter((r) => r.status === 'consumed')).toHaveLength(1)
    expect(requestRow(h, requestId)).toMatchObject({ status: 'completed', completed_sale_id: saleId })
    expect(auditRows(h, 'inventory.reservation.consumed')).toHaveLength(1)
    expect(auditRows(h, 'customer_request.completed', requestId)).toHaveLength(1)
    // No negative ledger state or over-consumption.
    expect(stateQty(h.db, lotId, 'reserved')).toBeGreaterThanOrEqual(0)
    expect(stateQty(h.db, lotId, 'saleable')).toBeGreaterThanOrEqual(0)
  })
})
