/**
 * INV-08 (#17) cold-storage locations, temperature log and excursion quarantine.
 *
 * Synthetic seeded demo store + the shared sales test-product fixtures. Every
 * write goes through the real HTTP routes/services; SQL is used only to read
 * append-only ledger/audit rows and set up the product storage class.
 *
 * Acceptance scenarios covered:
 *  1. an in-range reading records a log with no excursion / no stock change;
 *  2. an out-of-range reading opens a pending-review excursion and quarantines
 *     affected saleable lots (never saleable while quarantined);
 *  3. missing sensor/location metadata is rejected and correction history is
 *     retained (original + superseding log; no auto-release of quarantine).
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'

vi.setConfig({ testTimeout: 120000, hookTimeout: 120000 })

import { DEMO, authHeaders, login, makeHarness, type TestHarness } from '../helpers/app'
import { createCustomer, createTestProduct, stateQty, type TestProduct } from './sales-fixtures'
import { appendStockMovement, moveStockState } from '../../src/server/services/inventory-core'
import { addLot, addPurchase, createProduct, createSupplier } from './ops-fixtures'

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

function userId(h: TestHarness, username: string): string {
  return (h.db.prepare('SELECT id FROM users WHERE username = ?').get(username) as { id: string }).id
}

/** Cold-class test product (default storage class `cold`) with one lot. */
function coldProduct(h: TestHarness, sku: string, storageClass: string | null = 'cold', qty = 40): TestProduct {
  const product = createTestProduct(h.db, {
    sku,
    name: `Cold Test ${sku}`,
    packSizeBase: 10,
    lots: [{ batch: `${sku}-A`, expiry: '2027-06-30', qty, mrpPaise: 8000, costMicros: 500_000_000 }],
  })
  if (storageClass !== null) {
    h.db.prepare('UPDATE product_rules SET storage_class = ? WHERE product_id = ?').run(storageClass, product.productId)
  }
  return product
}

function auditRows(h: TestHarness, action: string, entityId?: string): any[] {
  return (
    entityId
      ? h.db.prepare('SELECT * FROM audit_events WHERE action = ? AND entity_id = ? ORDER BY rowid').all(action, entityId)
      : h.db.prepare('SELECT * FROM audit_events WHERE action = ? ORDER BY rowid').all(action)
  ) as any[]
}

function excursionEvents(h: TestHarness, excursionId: string): any[] {
  return h.db.prepare('SELECT * FROM temperature_excursion_events WHERE excursion_id = ? ORDER BY rowid').all(excursionId) as any[]
}

interface LocationFixture {
  id: string
  code: string
  minTempMilliC: number
  maxTempMilliC: number
}

async function createLocation(
  h: TestHarness,
  session: Session,
  overrides: Record<string, unknown> = {},
): Promise<LocationFixture & Record<string, any>> {
  const res = await request(h.app)
    .post('/api/storage-locations')
    .set(authHeaders(session))
    .send({ code: 'COLD-01', name: 'Vaccine fridge', storageClass: 'cold', minTempMilliC: 2000, maxTempMilliC: 8000, rack: 'C-01', ...overrides })
  expect(res.status).toBe(200)
  return res.body
}

async function logReading(
  h: TestHarness,
  session: Session,
  locationId: string,
  tempMilliC: number,
  extra: Record<string, unknown> = {},
) {
  return request(h.app)
    .post('/api/temperature-logs')
    .set(authHeaders(session))
    .send({ locationId, observedAt: h.now().toISOString(), tempMilliC, source: 'manual', sensorId: 'THERMO-01', ...extra })
}

function saleBody(productId: string, qtyUnits: number, idempotencyKey: string) {
  const amountPaise = qtyUnits * 800
  return {
    idempotencyKey,
    items: [{ productId, unitCode: 'tablet', qtyUnits }],
    tenders: [{ mode: 'cash', amountPaise, tenderedPaise: amountPaise }],
  }
}

/** Create a customer request and reserve `qtyBase` units (ready) — used by the reserved-stock safety cases. */
async function createReadyRequest(
  h: TestHarness,
  session: Session,
  input: { customerId: string; productId: string; qtyBase: number },
): Promise<{ id: string; reservationIds: string[] }> {
  const created = await request(h.app).post('/api/customer-requests').set(authHeaders(session)).send({ customerId: input.customerId, productId: input.productId, qtyBase: input.qtyBase, createShortage: false })
  expect(created.status).toBe(200)
  const ready = await request(h.app)
    .patch(`/api/customer-requests/${created.body.id}`)
    .set(authHeaders(session))
    .send({ status: 'ready', readyQtyBase: input.qtyBase })
  expect(ready.status).toBe(200)
  return {
    id: created.body.id as string,
    reservationIds: (ready.body.reservations as Array<{ id: string; status: string }>).filter((r) => r.status === 'active').map((r) => r.id),
  }
}

describe('INV-08 temperature logging (normal readings + metadata validation)', () => {
  it('records in-range readings with sensor/location/operator/source metadata, inclusive limits and no stock change', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'pharmacist', 'stock', 'cashier', 'accountant'])
    const loc = await createLocation(h, s.owner)
    expect(loc).toMatchObject({ code: 'COLD-01', storageClass: 'cold', minTempMilliC: 2000, maxTempMilliC: 8000, active: true, affectedLotCount: 0 })

    const stocky = coldProduct(h, 'TEST-COLD-INRANGE')
    const lotA = stocky.lotIds[0]
    const movementsBefore = (h.db.prepare('SELECT COUNT(*) AS c FROM stock_movements').get() as { c: number }).c

    // In-range reading recorded by the stock clerk; operator comes from the session, never the client.
    const mid = await logReading(h, s.stock, loc.id, 5200, { notes: 'Morning round', source: 'manual' })
    expect(mid.status).toBe(200)
    expect(mid.body).toMatchObject({
      duplicate: false,
      excursion: null,
      log: {
        locationId: loc.id, locationCode: 'COLD-01', tempMilliC: 5200, minTempMilliC: 2000, maxTempMilliC: 8000,
        inRange: true, source: 'manual', sensorId: 'THERMO-01', operatorUserId: userId(h, 'stockclerk'), operatorName: 'Demo Stock Clerk',
        status: 'recorded', excursionId: null, excursionStatus: null,
      },
    })
    expect(auditRows(h, 'coldchain.temperature_log.recorded', mid.body.log.id)).toHaveLength(1)
    // Inclusive boundaries are in range.
    expect((await logReading(h, s.stock, loc.id, 2000)).body.log.inRange).toBe(true)
    expect((await logReading(h, s.stock, loc.id, 8000)).body.log.inRange).toBe(true)
    // No excursion, no quarantine, no stock movement from in-range logs.
    expect((h.db.prepare('SELECT COUNT(*) AS c FROM temperature_excursions').get() as { c: number }).c).toBe(0)
    expect((h.db.prepare('SELECT COUNT(*) AS c FROM stock_movements').get() as { c: number }).c).toBe(movementsBefore)
    expect(stateQty(h.db, lotA, 'saleable')).toBe(40)
    expect(stateQty(h.db, lotA, 'quarantined')).toBe(0)

    // The list is dated, newest first, filterable and includes the operator / range / source.
    const list = await request(h.app).get(`/api/temperature-logs?locationId=${loc.id}`).set(authHeaders(s.cashier))
    expect(list.status).toBe(200)
    expect(list.body.total).toBe(3)
    expect(list.body.items.map((l: any) => l.tempMilliC)).toEqual([8000, 2000, 5200])
    const filtered = await request(h.app).get(`/api/temperature-logs?locationId=${loc.id}&from=2026-12-22&to=2026-12-22`).set(authHeaders(s.accountant))
    expect(filtered.body.total).toBe(3)

    // RBAC: cashier/accountant cannot record; stock clerk, pharmacist and owner can.
    expect((await logReading(h, s.cashier, loc.id, 5000)).status).toBe(403)
    expect((await logReading(h, s.accountant, loc.id, 5000)).status).toBe(403)
    expect((await request(h.app).post('/api/temperature-logs').set(authHeaders(s.pharmacist)).send({ locationId: loc.id, observedAt: h.now().toISOString(), tempMilliC: 5000, sensorId: 'THERMO-02' })).status).toBe(200)
    expect((await request(h.app).post('/api/temperature-logs').set(authHeaders(s.owner)).send({ locationId: loc.id, observedAt: h.now().toISOString(), tempMilliC: 5000, sensorId: 'THERMO-03' })).status).toBe(200)
  })

  it('rejects missing sensor/location metadata and invalid timestamps/readings without creating anything', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'stock'])
    const loc = await createLocation(h, s.owner)
    const before = {
      logs: (h.db.prepare('SELECT COUNT(*) AS c FROM temperature_logs').get() as { c: number }).c,
      excursions: (h.db.prepare('SELECT COUNT(*) AS c FROM temperature_excursions').get() as { c: number }).c,
      movements: (h.db.prepare('SELECT COUNT(*) AS c FROM stock_movements').get() as { c: number }).c,
    }
    const cases: Array<{ body: Record<string, unknown>; code: string; status?: number }> = [
      { body: { locationId: loc.id, observedAt: h.now().toISOString(), tempMilliC: 5000 }, code: 'VALIDATION_ERROR' }, // no sensorId
      { body: { locationId: loc.id, observedAt: h.now().toISOString(), tempMilliC: 5000, sensorId: '   ' }, code: 'VALIDATION_ERROR' },
      { body: { observedAt: h.now().toISOString(), tempMilliC: 5000, sensorId: 'THERMO-01' }, code: 'LOCATION_REQUIRED' }, // no location
      { body: { locationId: 'missing-location', observedAt: h.now().toISOString(), tempMilliC: 5000, sensorId: 'THERMO-01' }, code: 'NOT_FOUND', status: 404 },
      { body: { locationId: loc.id, observedAt: 'not-a-date', tempMilliC: 5000, sensorId: 'THERMO-01' }, code: 'INVALID_TIMESTAMP' },
      { body: { locationId: loc.id, observedAt: '2099-01-01T00:00:00.000Z', tempMilliC: 5000, sensorId: 'THERMO-01' }, code: 'OBSERVED_AT_IN_FUTURE' },
      { body: { locationId: loc.id, observedAt: h.now().toISOString(), tempMilliC: 5.5, sensorId: 'THERMO-01' }, code: 'VALIDATION_ERROR' },
      { body: { locationId: loc.id, observedAt: h.now().toISOString(), tempMilliC: 5000.5, sensorId: 'THERMO-01' }, code: 'VALIDATION_ERROR' },
      { body: { locationId: loc.id, observedAt: h.now().toISOString(), tempMilliC: 200000, sensorId: 'THERMO-01' }, code: 'INVALID_TEMPERATURE' },
      { body: { locationId: loc.id, observedAt: h.now().toISOString(), tempMilliC: 5000, sensorId: 'THERMO-01', source: 'telepathy' }, code: 'VALIDATION_ERROR' },
    ]
    for (const c of cases) {
      const res = await request(h.app).post('/api/temperature-logs').set(authHeaders(s.stock)).send(c.body)
      expect(res.status, JSON.stringify(c.body)).toBe(c.status ?? 400)
      expect(res.body.error.code, JSON.stringify(c.body)).toBe(c.code)
    }
    expect((h.db.prepare('SELECT COUNT(*) AS c FROM temperature_logs').get() as { c: number }).c).toBe(before.logs)
    expect((h.db.prepare('SELECT COUNT(*) AS c FROM temperature_excursions').get() as { c: number }).c).toBe(before.excursions)
    expect((h.db.prepare('SELECT COUNT(*) AS c FROM stock_movements').get() as { c: number }).c).toBe(before.movements)
  })
})

describe('INV-08 excursion detection and quarantine', () => {
  it('quarantines affected cold-class lots on an out-of-range reading, keeps room stock saleable, and blocks billing until reviewed', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'pharmacist', 'cashier', 'stock', 'accountant'])
    const loc = await createLocation(h, s.stock) // stock clerk may configure + log
    const cold = coldProduct(h, 'TEST-COLD-EXC', 'cold', 40)
    const room = coldProduct(h, 'TEST-ROOM-EXC', 'room', 25)
    const coldLot = cold.lotIds[0]
    const roomLot = room.lotIds[0]

    const res = await logReading(h, s.stock, loc.id, 12400, { notes: 'Fridge door left open' })
    expect(res.status).toBe(200)
    // Excursion record.
    expect(res.body.excursion).toMatchObject({
      locationId: loc.id, locationCode: 'COLD-01', status: 'pending_review', tempMilliC: 12400,
      minTempMilliC: 2000, maxTempMilliC: 8000, deviationMilliC: 4400,
      affectedLotCount: 1, affectedQtyBase: 40, pendingLotCount: 1, pendingQtyBase: 40,
      reviewOwnerUserId: null, resolutionDisposition: null,
    })
    expect(res.body.excursion.lots).toEqual([
      expect.objectContaining({
        lotId: coldLot, productId: cold.productId, qtyBase: 40, disposition: 'pending', dispositionReason: null,
        balances: expect.objectContaining({ saleable: 0, quarantined: 40 }),
      }),
    ])
    expect(res.body.log).toMatchObject({ inRange: false, excursionId: res.body.excursion.id, excursionStatus: 'pending_review' })
    const excursionId = res.body.excursion.id as string

    // Only the cold-class lot moved saleable -> quarantined; room lot untouched.
    expect(stateQty(h.db, coldLot, 'saleable')).toBe(0)
    expect(stateQty(h.db, coldLot, 'quarantined')).toBe(40)
    expect(stateQty(h.db, roomLot, 'saleable')).toBe(25)
    expect(stateQty(h.db, roomLot, 'quarantined')).toBe(0)
    // Audit + append-only review history.
    expect(auditRows(h, 'coldchain.excursion.detected', excursionId)).toHaveLength(1)
    expect(auditRows(h, 'inventory.lot.cold_quarantined', coldLot)).toHaveLength(1)
    expect(auditRows(h, 'inventory.lot.cold_quarantined', roomLot)).toHaveLength(0)
    const events = excursionEvents(h, excursionId)
    expect(events.map((e) => e.type)).toEqual(['detected', 'lot_quarantined'])
    expect(events[1]).toMatchObject({ lot_id: coldLot, qty_base: 40 })

    // Quarantined stock is not saleable: the normal sale commit is refused (no invoice, no movement).
    const blocked = await request(h.app).post('/api/sales').set(authHeaders(s.cashier)).send(saleBody(cold.productId, 1, 'inv08-blocked-sale'))
    expect(blocked.status).toBe(409)
    expect(blocked.body.error.code).toBe('INSUFFICIENT_STOCK')
    expect((h.db.prepare('SELECT COUNT(*) AS c FROM sales').get() as { c: number }).c).toBe(0)
    expect(stateQty(h.db, coldLot, 'quarantined')).toBe(40)

    // Pending excursion visible in list/summary; accountant can read but not review.
    const pending = await request(h.app).get('/api/temperature-excursions?status=pending_review').set(authHeaders(s.accountant))
    expect(pending.status).toBe(200)
    expect(pending.body.items.map((e: any) => e.id)).toEqual([excursionId])
    const summary = await request(h.app).get('/api/cold-chain/summary').set(authHeaders(s.accountant))
    expect(summary.body).toMatchObject({ pendingExcursions: 1, quarantineQtyBase: 40, locations: 1, activeLocations: 1 })
    // Review is pharmacist/owner only: stock clerk and cashier get 403 on review actions.
    const reviewBody = { disposition: 'released_saleable', reason: 'Fridge recovered; pharmacist assessed' }
    for (const session of [s.stock, s.cashier, s.accountant]) {
      const denied = await request(h.app).post(`/api/temperature-excursions/${excursionId}/lots/${coldLot}/disposition`).set(authHeaders(session)).send(reviewBody)
      expect(denied.status).toBe(403)
    }
    expect(stateQty(h.db, coldLot, 'quarantined')).toBe(40) // denied reviews changed nothing

    // Unresolved with pending lots cannot be closed without a disposition.
    const unresolved = await request(h.app).post(`/api/temperature-excursions/${excursionId}/resolve`).set(authHeaders(s.pharmacist)).send({ reason: 'Trying to close without disposition' })
    expect(unresolved.status).toBe(409)
    expect(unresolved.body.error.code).toBe('PENDING_LOT_DISPOSITIONS')

    // Owner (review permission) can assign the action owner and add a dated note.
    const reviewers = await request(h.app).get('/api/cold-chain/reviewers').set(authHeaders(s.pharmacist))
    expect(reviewers.status).toBe(200)
    expect(reviewers.body.items.map((u: any) => u.username).sort()).toEqual(['owner', 'pharmacist'])
    const ownerId = reviewers.body.items.find((u: any) => u.username === 'pharmacist').id
    const invalidOwner = await request(h.app).patch(`/api/temperature-excursions/${excursionId}`).set(authHeaders(s.pharmacist)).send({ ownerUserId: userId(h, 'cashier') })
    expect(invalidOwner.status).toBe(400)
    expect(invalidOwner.body.error.code).toBe('INVALID_OWNER')
    const assigned = await request(h.app).patch(`/api/temperature-excursions/${excursionId}`).set(authHeaders(s.pharmacist)).send({ ownerUserId: ownerId, note: 'Pharmacist reviewing the excursion' })
    expect(assigned.status).toBe(200)
    expect(assigned.body).toMatchObject({ reviewOwnerUserId: ownerId, reviewOwnerName: 'Demo Pharmacist' })
    expect(assigned.body.events.map((e: any) => e.type)).toEqual(expect.arrayContaining(['assigned', 'note']))

    // Pharmacist releases the lot to saleable with a reason; movement is quarantined -> saleable, audited.
    const released = await request(h.app).post(`/api/temperature-excursions/${excursionId}/lots/${coldLot}/disposition`).set(authHeaders(s.pharmacist)).send(reviewBody)
    expect(released.status).toBe(200)
    expect(released.body.status).toBe('pending_review') // still needs explicit review resolution
    expect(released.body.lots[0]).toMatchObject({ lotId: coldLot, disposition: 'released_saleable', dispositionReason: reviewBody.reason, dispositionByName: 'Demo Pharmacist' })
    expect(stateQty(h.db, coldLot, 'quarantined')).toBe(0)
    expect(stateQty(h.db, coldLot, 'saleable')).toBe(40)
    expect(auditRows(h, 'inventory.lot.cold_excursion_released', coldLot)).toHaveLength(1)
    expect((h.db.prepare("SELECT state, qty_delta FROM stock_movements WHERE type = 'cold_excursion_release' AND source_id = ? ORDER BY rowid").all(excursionId) as any[])).toEqual([
      { state: 'quarantined', qty_delta: -40 },
      { state: 'saleable', qty_delta: 40 },
    ])
    // The original quarantine group moved saleable out and quarantined in (two rows in one group).
    const quarantineMoves = h.db.prepare("SELECT state, qty_delta FROM stock_movements WHERE type = 'cold_excursion_quarantine' AND source_id = ? ORDER BY rowid").all(excursionId) as any[]
    expect(quarantineMoves).toEqual([
      { state: 'saleable', qty_delta: -40 },
      { state: 'quarantined', qty_delta: 40 },
    ])

    // Repeat disposition with the same outcome is idempotent (no second movement/audit).
    const repeatDisposition = await request(h.app).post(`/api/temperature-excursions/${excursionId}/lots/${coldLot}/disposition`).set(authHeaders(s.pharmacist)).send(reviewBody)
    expect(repeatDisposition.status).toBe(200)
    expect(repeatDisposition.body.duplicate).toBe(true)
    expect(auditRows(h, 'inventory.lot.cold_excursion_released', coldLot)).toHaveLength(1)
    // A conflicting disposition is rejected.
    const conflicting = await request(h.app).post(`/api/temperature-excursions/${excursionId}/lots/${coldLot}/disposition`).set(authHeaders(s.pharmacist)).send({ disposition: 'disposed', reason: 'different' })
    expect(conflicting.status).toBe(409)
    expect(conflicting.body.error.code).toBe('LOT_ALREADY_DISPOSITIONED')

    // Resolve the review with a reason; repeated identical resolve is idempotent.
    const resolved = await request(h.app).post(`/api/temperature-excursions/${excursionId}/resolve`).set(authHeaders(s.pharmacist)).send({ reason: 'Pharmacist assessed the excursion and released the lot' })
    expect(resolved.status).toBe(200)
    expect(resolved.body).toMatchObject({
      status: 'resolved', resolutionDisposition: 'released_saleable', resolutionReason: 'Pharmacist assessed the excursion and released the lot',
      resolvedByName: 'Demo Pharmacist', pendingLotCount: 0, pendingQtyBase: 0,
    })
    expect(resolved.body.resolvedAt).toBeTruthy()
    expect(resolved.body.events.map((e: any) => e.type)).toEqual(['detected', 'lot_quarantined', 'assigned', 'note', 'lot_disposition', 'resolved'])
    expect(auditRows(h, 'coldchain.excursion.resolved', excursionId)).toHaveLength(1)
    const resolvedAgain = await request(h.app).post(`/api/temperature-excursions/${excursionId}/resolve`).set(authHeaders(s.pharmacist)).send({ reason: 'Pharmacist assessed the excursion and released the lot' })
    expect(resolvedAgain.status).toBe(200)
    expect(resolvedAgain.body.duplicate).toBe(true)
    expect(auditRows(h, 'coldchain.excursion.resolved', excursionId)).toHaveLength(1)
    const resolvedDifferent = await request(h.app).post(`/api/temperature-excursions/${excursionId}/resolve`).set(authHeaders(s.pharmacist)).send({ reason: 'different reason' })
    expect(resolvedDifferent.status).toBe(409)
    expect(resolvedDifferent.body.error.code).toBe('EXCURSION_ALREADY_RESOLVED')

    // After release the lot is saleable again through the normal commit path.
    const sale = await request(h.app).post('/api/sales').set(authHeaders(s.cashier)).send(saleBody(cold.productId, 1, 'inv08-after-release-sale'))
    expect(sale.status).toBe(200)
    expect(stateQty(h.db, coldLot, 'saleable')).toBe(39)
  })

  it('dispose and supplier-return dispositions: disposed stock is never saleable; supplier-return keeps stock quarantined for the EXP-02 flow', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'pharmacist', 'cashier', 'stock'])
    const loc = await createLocation(h, s.owner)

    // --- disposed ---
    const coldA = coldProduct(h, 'TEST-COLD-DISP', 'cold', 30)
    const lotA = coldA.lotIds[0]
    const excA = (await logReading(h, s.stock, loc.id, 11000)).body.excursion
    const disposed = await request(h.app).post(`/api/temperature-excursions/${excA.id}/resolve`).set(authHeaders(s.pharmacist)).send({ disposition: 'disposed', reason: 'Exposed beyond acceptable range; disposed as waste' })
    expect(disposed.status).toBe(200)
    expect(disposed.body).toMatchObject({ status: 'resolved', resolutionDisposition: 'disposed', pendingLotCount: 0 })
    expect(disposed.body.lots[0]).toMatchObject({ lotId: lotA, disposition: 'disposed' })
    expect(stateQty(h.db, lotA, 'quarantined')).toBe(0)
    expect(stateQty(h.db, lotA, 'disposed')).toBe(30)
    expect(stateQty(h.db, lotA, 'saleable')).toBe(0)
    expect(auditRows(h, 'inventory.lot.cold_excursion_disposed', lotA)).toHaveLength(1)
    const blockedSale = await request(h.app).post('/api/sales').set(authHeaders(s.cashier)).send(saleBody(coldA.productId, 1, 'inv08-disposed-sale'))
    expect(blockedSale.status).toBe(409)
    expect(blockedSale.body.error.code).toBe('INSUFFICIENT_STOCK')

    // --- supplier return: stock stays quarantined, never saleable ---
    const coldB = coldProduct(h, 'TEST-COLD-SUPRET', 'cold', 20)
    const lotB = coldB.lotIds[0]
    const excB = (await logReading(h, s.stock, loc.id, 13000)).body.excursion
    const supplierMark = await request(h.app).post(`/api/temperature-excursions/${excB.id}/resolve`).set(authHeaders(s.pharmacist)).send({ disposition: 'supplier_return', reason: 'Return to supplier under cold-chain claim' })
    expect(supplierMark.status).toBe(200)
    expect(supplierMark.body).toMatchObject({ status: 'resolved', resolutionDisposition: 'supplier_return' })
    expect(supplierMark.body.lots[0]).toMatchObject({ lotId: lotB, disposition: 'supplier_return' })
    // No stock movement on supplier-return disposition: the stock remains in quarantine.
    expect(stateQty(h.db, lotB, 'quarantined')).toBe(20)
    expect(stateQty(h.db, lotB, 'saleable')).toBe(0)
    expect(stateQty(h.db, lotB, 'returned')).toBe(0)
    const supAudit = auditRows(h, 'inventory.lot.cold_excursion_supplier_return_marked', lotB)
    expect(supAudit).toHaveLength(1)
    expect(JSON.parse(supAudit[0].after_json)).toMatchObject({ stockRemainsQuarantined: true, excursionDisposition: 'supplier_return' })
    const blockedSupplierSale = await request(h.app).post('/api/sales').set(authHeaders(s.cashier)).send(saleBody(coldB.productId, 1, 'inv08-supplier-sale'))
    expect(blockedSupplierSale.status).toBe(409)
    expect(blockedSupplierSale.body.error.code).toBe('INSUFFICIENT_STOCK')
  })

  it('explicit lot assignment overrides the class fallback, can be cleared, and never changes stock', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'stock', 'cashier'])
    const coldLoc = await createLocation(h, s.owner, { code: 'COLD-01', storageClass: 'cold' })
    const secondLoc = await createLocation(h, s.owner, { code: 'COLD-02', name: 'Second fridge', storageClass: 'cold' })
    const cold = coldProduct(h, 'TEST-COLD-ASSIGN', 'cold', 20)
    const room = coldProduct(h, 'TEST-ROOM-ASSIGN', 'room', 15)
    const coldLot = cold.lotIds[0]
    const roomLot = room.lotIds[0]
    const movementsBefore = (h.db.prepare('SELECT COUNT(*) AS c FROM stock_movements').get() as { c: number }).c

    // A room-class lot explicitly assigned to the cold location becomes affected; the cold-class lot
    // moved explicitly to the second fridge is no longer affected by COLD-01's excursion.
    const assignRoom = await request(h.app).patch(`/api/inventory/lots/${roomLot}/storage-location`).set(authHeaders(s.stock)).send({ storageLocationId: coldLoc.id })
    expect(assignRoom.status).toBe(200)
    expect(assignRoom.body).toMatchObject({ lotId: roomLot, storageLocationId: coldLoc.id, locationCode: 'COLD-01', changed: true })
    const assignCold = await request(h.app).patch(`/api/inventory/lots/${coldLot}/storage-location`).set(authHeaders(s.stock)).send({ storageLocationId: secondLoc.id })
    expect(assignCold.status).toBe(200)
    expect(assignCold.body).toMatchObject({ storageLocationId: secondLoc.id, locationCode: 'COLD-02' })
    // Assignment is metadata only: no stock movement/quantity changed.
    expect((h.db.prepare('SELECT COUNT(*) AS c FROM stock_movements').get() as { c: number }).c).toBe(movementsBefore)
    expect(stateQty(h.db, roomLot, 'saleable')).toBe(15)
    expect(stateQty(h.db, coldLot, 'saleable')).toBe(20)
    expect(auditRows(h, 'inventory.lot.storage_location_changed', roomLot)).toHaveLength(1)

    // Affected previews on the locations reflect explicit assignments.
    const loc1 = await request(h.app).get(`/api/storage-locations/${coldLoc.id}`).set(authHeaders(s.owner))
    expect(loc1.body).toMatchObject({ affectedLotCount: 1, affectedQtyBase: 15 })
    const loc2 = await request(h.app).get(`/api/storage-locations/${secondLoc.id}`).set(authHeaders(s.owner))
    expect(loc2.body).toMatchObject({ affectedLotCount: 1, affectedQtyBase: 20 })

    // Excursion at COLD-01 quarantines only the explicitly assigned room lot.
    const exc = (await logReading(h, s.stock, coldLoc.id, 12500)).body.excursion
    expect(exc.affectedLotCount).toBe(1)
    expect(exc.lots.map((l: any) => l.lotId)).toEqual([roomLot])
    expect(stateQty(h.db, roomLot, 'quarantined')).toBe(15)
    expect(stateQty(h.db, coldLot, 'saleable')).toBe(20) // in COLD-02, still saleable

    // Clearing the assignment (null) removes the lot from the affected set; forbidden for non-managers.
    const denied = await request(h.app).patch(`/api/inventory/lots/${roomLot}/storage-location`).set(authHeaders(s.cashier)).send({ storageLocationId: null })
    expect(denied.status).toBe(403)
    const cleared = await request(h.app).patch(`/api/inventory/lots/${roomLot}/storage-location`).set(authHeaders(s.stock)).send({ storageLocationId: null })
    expect(cleared.status).toBe(200)
    expect(cleared.body).toMatchObject({ storageLocationId: null, changed: true })
    const loc1After = await request(h.app).get(`/api/storage-locations/${coldLoc.id}`).set(authHeaders(s.owner))
    expect(loc1After.body).toMatchObject({ affectedLotCount: 0, affectedQtyBase: 0 })
    // Assignment validation.
    expect((await request(h.app).patch(`/api/inventory/lots/${roomLot}/storage-location`).set(authHeaders(s.stock)).send({ storageLocationId: 'missing' })).status).toBe(404)
  })
})

describe('INV-08 corrections, import, limits, rollback and concurrency', () => {
  it('retains correction history, re-evaluates the corrected reading, and never auto-releases an existing excursion', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'pharmacist', 'stock', 'cashier'])
    const loc = await createLocation(h, s.owner)

    // 1. In-range log corrected to an out-of-range reading => original superseded, correction retained, new excursion opens.
    const inRange = await logReading(h, s.stock, loc.id, 5200, { notes: 'Initial reading' })
    expect(inRange.body.log.inRange).toBe(true)
    const beforeCorrect = await request(h.app).post(`/api/temperature-logs/${inRange.body.log.id}/correct`).set(authHeaders(s.cashier)).send({ tempMilliC: 12000, reason: 'cashier should not correct' })
    expect(beforeCorrect.status).toBe(403)
    const corrected = await request(h.app).post(`/api/temperature-logs/${inRange.body.log.id}/correct`).set(authHeaders(s.stock)).send({ tempMilliC: 12000, reason: 'Transposed digits on the log sheet; thermometer showed 12.0°C' })
    expect(corrected.status).toBe(200)
    expect(corrected.body.supersedes).toBe(inRange.body.log.id)
    expect(corrected.body.log).toMatchObject({
      tempMilliC: 12000, inRange: false, status: 'recorded', correctsLogId: inRange.body.log.id,
      correctionReason: 'Transposed digits on the log sheet; thermometer showed 12.0°C', operatorName: 'Demo Stock Clerk',
    })
    expect(corrected.body.excursion).toMatchObject({ status: 'pending_review', tempMilliC: 12000 })
    // The original row is retained (not deleted) as superseded with a link to the correction.
    const originalAfter = await request(h.app).get(`/api/temperature-logs/${inRange.body.log.id}`).set(authHeaders(s.owner))
    expect(originalAfter.body.log).toMatchObject({ status: 'superseded', supersededByLogId: corrected.body.log.id, tempMilliC: 5200 })
    expect(originalAfter.body.log.supersededByLogId).toBe(corrected.body.log.id)
    expect(originalAfter.body.corrections.map((l: any) => l.id)).toEqual([corrected.body.log.id])
    expect(corrected.body.excursion.affectedLotCount).toBe(0) // no cold lots in this test
    expect(auditRows(h, 'coldchain.temperature_log.corrected', inRange.body.log.id)).toHaveLength(1)
    // Correcting the already-superseded original again is rejected.
    const twice = await request(h.app).post(`/api/temperature-logs/${inRange.body.log.id}/correct`).set(authHeaders(s.stock)).send({ tempMilliC: 5000, reason: 'second correction' })
    expect(twice.status).toBe(409)
    expect(twice.body.error.code).toBe('LOG_ALREADY_CORRECTED')

    // 2. Out-of-range log creates an excursion + quarantine; a correction to an in-range value keeps the review open.
    const cold = coldProduct(h, 'TEST-COLD-CORR', 'cold', 20)
    const lotId = cold.lotIds[0]
    const bad = await logReading(h, s.stock, loc.id, 12500, { externalRef: 'orig-1' })
    const excursionId = bad.body.excursion.id as string
    expect(stateQty(h.db, lotId, 'quarantined')).toBe(20)
    const fix = await request(h.app).post(`/api/temperature-logs/${bad.body.log.id}/correct`).set(authHeaders(s.pharmacist)).send({ tempMilliC: 5000, reason: 'Thermometer reset before the reading; actual was 5.0°C' })
    expect(fix.status).toBe(200)
    expect(fix.body.log).toMatchObject({ tempMilliC: 5000, inRange: true, correctsLogId: bad.body.log.id })
    expect(fix.body.excursion).toBeNull()
    // Original excursion is still pending, stock is still quarantined, and the correction is in its history.
    const stillPending = await request(h.app).get(`/api/temperature-excursions/${excursionId}`).set(authHeaders(s.owner))
    expect(stillPending.body).toMatchObject({ status: 'pending_review', pendingLotCount: 1, pendingQtyBase: 20 })
    expect(stateQty(h.db, lotId, 'quarantined')).toBe(20)
    expect(stateQty(h.db, lotId, 'saleable')).toBe(0)
    const events = stillPending.body.events
    expect(events.map((e: any) => e.type)).toEqual(expect.arrayContaining(['detected', 'lot_quarantined', 'log_corrected']))
    const correctionEvent = events.find((e: any) => e.type === 'log_corrected')
    expect(correctionEvent.reason).toContain('corrected to 5.0°C')
    // The correction does not silently release; an explicit pharmacist disposition is still required.
    const release = await request(h.app).post(`/api/temperature-excursions/${excursionId}/resolve`).set(authHeaders(s.pharmacist)).send({ disposition: 'released_saleable', reason: 'Pharmacist reviewed the correction and released the lot' })
    expect(release.status).toBe(200)
    expect(stateQty(h.db, lotId, 'saleable')).toBe(20)
    expect(stateQty(h.db, lotId, 'quarantined')).toBe(0)
    // List shows both rows with statuses; filtering by superseded finds only the original.
    const superseded = await request(h.app).get(`/api/temperature-logs?status=superseded&locationId=${loc.id}`).set(authHeaders(s.owner))
    expect(superseded.body.items.map((l: any) => l.id).sort()).toEqual([inRange.body.log.id, bad.body.log.id].sort())
  })

  it('bulk sensor import validates all rows atomically, triggers excursions/quarantine and is idempotent by externalRef', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'stock', 'cashier'])
    const loc = await createLocation(h, s.owner, { code: 'COLD-IMP', storageClass: 'cold' })
    const cold = coldProduct(h, 'TEST-COLD-IMPORT', 'cold', 30)
    const lotId = cold.lotIds[0]

    // Missing sensorId in any row rejects the whole batch (no partial log/quarantine).
    const badBatch = await request(h.app).post('/api/temperature-logs/import').set(authHeaders(s.stock)).send({
      readings: [
        { locationCode: 'COLD-IMP', observedAt: '2026-12-22T06:00:00.000Z', tempMilliC: 5000, sensorId: 'LOGGER-A', externalRef: 'imp-a' },
        { locationCode: 'COLD-IMP', observedAt: '2026-12-22T06:05:00.000Z', tempMilliC: 5000 },
      ],
    })
    expect(badBatch.status).toBe(400)
    expect(badBatch.body.error.code).toBe('VALIDATION_ERROR')
    expect((h.db.prepare('SELECT COUNT(*) AS c FROM temperature_logs').get() as { c: number }).c).toBe(0)
    expect(stateQty(h.db, lotId, 'quarantined')).toBe(0)

    // Valid batch: two in-range readings and one out-of-range; one out-of-range quarantines cold lot once.
    const readings = [
      { locationCode: 'COLD-IMP', observedAt: '2026-12-22T06:00:00.000Z', tempMilliC: 5000, sensorId: 'LOGGER-A', externalRef: 'imp-1' },
      { locationCode: 'COLD-IMP', observedAt: '2026-12-22T06:15:00.000Z', tempMilliC: 5500, sensorId: 'LOGGER-A', externalRef: 'imp-2' },
      { locationCode: 'COLD-IMP', observedAt: '2026-12-22T06:30:00.000Z', tempMilliC: 11500, sensorId: 'LOGGER-A', externalRef: 'imp-3', notes: 'Door alarm' },
    ]
    const imported = await request(h.app).post('/api/temperature-logs/import').set(authHeaders(s.stock)).send({ readings })
    expect(imported.status).toBe(200)
    expect(imported.body).toMatchObject({ received: 3, created: 3, duplicates: 0 })
    expect(imported.body.logs.map((l: any) => l.source)).toEqual(['sensor_import', 'sensor_import', 'sensor_import'])
    expect(imported.body.logs.map((l: any) => l.externalRef)).toEqual(['imp-1', 'imp-2', 'imp-3'])
    expect(imported.body.excursions).toHaveLength(1)
    expect(imported.body.excursions[0]).toMatchObject({ status: 'pending_review', affectedQtyBase: 30, tempMilliC: 11500 })
    expect(stateQty(h.db, lotId, 'quarantined')).toBe(30)
    expect(stateQty(h.db, lotId, 'saleable')).toBe(0)

    // Idempotent re-import: no new logs, excursions or quarantine.
    const movementsBefore = (h.db.prepare('SELECT COUNT(*) AS c FROM stock_movements').get() as { c: number }).c
    const replay = await request(h.app).post('/api/temperature-logs/import').set(authHeaders(s.stock)).send({ readings })
    expect(replay.status).toBe(200)
    expect(replay.body).toMatchObject({ received: 3, created: 0, duplicates: 3 })
    expect(replay.body.logs).toHaveLength(3)
    expect((h.db.prepare('SELECT COUNT(*) AS c FROM temperature_logs').get() as { c: number }).c).toBe(3)
    expect((h.db.prepare('SELECT COUNT(*) AS c FROM temperature_excursions').get() as { c: number }).c).toBe(1)
    expect((h.db.prepare('SELECT COUNT(*) AS c FROM stock_movements').get() as { c: number }).c).toBe(movementsBefore)
    // Same externalRef with a different reading is rejected.
    const conflictRef = await request(h.app).post('/api/temperature-logs/import').set(authHeaders(s.stock)).send({
      readings: [{ locationCode: 'COLD-IMP', observedAt: '2026-12-22T06:00:00.000Z', tempMilliC: 5100, sensorId: 'LOGGER-A', externalRef: 'imp-1' }],
    })
    expect(conflictRef.status).toBe(409)
    expect(conflictRef.body.error.code).toBe('DUPLICATE_EXTERNAL_REF')
    // Cashier cannot import.
    expect((await request(h.app).post('/api/temperature-logs/import').set(authHeaders(s.cashier)).send({ readings })).status).toBe(403)
  })

  it('snapshots limits on each reading, audits location edits and blocks new readings for an inactive location', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'stock', 'pharmacist'])
    const loc = await createLocation(h, s.owner, { minTempMilliC: 2000, maxTempMilliC: 8000 })
    expect(loc.affectedLotCount).toBe(0)

    // Duplicate code / invalid range / bad permissions on config.
    const dup = await request(h.app).post('/api/storage-locations').set(authHeaders(s.owner)).send({ code: 'cold-01', name: 'Dup', storageClass: 'cold', minTempMilliC: 2000, maxTempMilliC: 8000 })
    expect(dup.status).toBe(409)
    expect(dup.body.error.code).toBe('LOCATION_CODE_EXISTS')
    const badRange = await request(h.app).post('/api/storage-locations').set(authHeaders(s.owner)).send({ code: 'COLD-BAD', name: 'Bad range', storageClass: 'cold', minTempMilliC: 9000, maxTempMilliC: 2000 })
    expect(badRange.status).toBe(400)
    expect(badRange.body.error.code).toBe('INVALID_TEMPERATURE_RANGE')
    expect((await request(h.app).post('/api/storage-locations').set(authHeaders(s.stock)).send({ code: 'COLD-STOCK', name: 'Stock allowed', storageClass: 'cold', minTempMilliC: 2000, maxTempMilliC: 8000 })).status).toBe(200)
    expect((await request(h.app).post('/api/storage-locations').set(authHeaders(s.pharmacist)).send({ code: 'COLD-PHARM', name: 'Pharmacist allowed', storageClass: 'cold', minTempMilliC: 2000, maxTempMilliC: 8000 })).status).toBe(200)
    // Next code would be COLD-04 if cashier were allowed — they are not.
    expect((await request(h.app).post('/api/storage-locations').set(authHeaders((await login(h.app, ...DEMO.cashier)))).send({ code: 'COLD-CASH', name: 'Cashier denied', storageClass: 'cold', minTempMilliC: 2000, maxTempMilliC: 8000 })).status).toBe(403)

    // Reading under the original limits (5.2°C) is in range.
    const first = await logReading(h, s.stock, loc.id, 5200)
    expect(first.body.log).toMatchObject({ tempMilliC: 5200, minTempMilliC: 2000, maxTempMilliC: 8000, inRange: true })

    // Tighten the approved range to 2–4°C: the old log keeps its snapshot, a new 5.2°C reading is now an excursion.
    const patched = await request(h.app).patch(`/api/storage-locations/${loc.id}`).set(authHeaders(s.owner)).send({ maxTempMilliC: 4000, notes: 'New SOP: max 4°C' })
    expect(patched.status).toBe(200)
    expect(patched.body).toMatchObject({ minTempMilliC: 2000, maxTempMilliC: 4000, notes: 'New SOP: max 4°C' })
    expect(auditRows(h, 'coldchain.location.updated', loc.id)).toHaveLength(1)
    const oldLog = await request(h.app).get(`/api/temperature-logs/${first.body.log.id}`).set(authHeaders(s.owner))
    expect(oldLog.body.log).toMatchObject({ tempMilliC: 5200, minTempMilliC: 2000, maxTempMilliC: 8000, inRange: true })
    const next = await logReading(h, s.stock, loc.id, 5200)
    expect(next.body.log).toMatchObject({ minTempMilliC: 2000, maxTempMilliC: 4000, inRange: false })
    expect(next.body.excursion).toMatchObject({ status: 'pending_review', deviationMilliC: 1200, minTempMilliC: 2000, maxTempMilliC: 4000 })
    const excursionId = next.body.excursion.id as string

    // Deactivating the location blocks new readings (existing review stays resolvable).
    const deactivated = await request(h.app).patch(`/api/storage-locations/${loc.id}`).set(authHeaders(s.owner)).send({ active: false })
    expect(deactivated.status).toBe(200)
    expect(deactivated.body.active).toBe(false)
    const inactiveLog = await logReading(h, s.stock, loc.id, 3000)
    expect(inactiveLog.status).toBe(409)
    expect(inactiveLog.body.error.code).toBe('LOCATION_INACTIVE')
    // Assigning a lot to an inactive location is refused too.
    const cold = coldProduct(h, 'TEST-COLD-INACTIVE', 'cold', 10)
    const assignInactive = await request(h.app).patch(`/api/inventory/lots/${cold.lotIds[0]}/storage-location`).set(authHeaders(s.owner)).send({ storageLocationId: loc.id })
    expect(assignInactive.status).toBe(409)
    // Active filter + re-activation.
    const activeOnly = await request(h.app).get('/api/storage-locations?active=true').set(authHeaders(s.owner))
    expect(activeOnly.body.items.some((l: any) => l.id === loc.id)).toBe(false)
    await request(h.app).patch(`/api/storage-locations/${loc.id}`).set(authHeaders(s.owner)).send({ active: true })
    // Resolving the still-open excursion works after reactivation.
    const resolved = await request(h.app).post(`/api/temperature-excursions/${excursionId}/resolve`).set(authHeaders(s.pharmacist)).send({ disposition: 'released_saleable', reason: 'No stock affected; review closed' })
    expect(resolved.status).toBe(200)
    expect(resolved.body).toMatchObject({ status: 'resolved', resolutionDisposition: 'no_affected_lots' })
  })

  it('rolls back log + excursion + quarantine + audit together on a late failure, and concurrent out-of-range readings quarantine once', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'pharmacist', 'stock'])
    const loc = await createLocation(h, s.owner)
    const cold = coldProduct(h, 'TEST-COLD-ROLLBACK', 'cold', 20)
    const lotId = cold.lotIds[0]
    const before = {
      logs: (h.db.prepare('SELECT COUNT(*) AS c FROM temperature_logs').get() as { c: number }).c,
      excursions: (h.db.prepare('SELECT COUNT(*) AS c FROM temperature_excursions').get() as { c: number }).c,
      events: (h.db.prepare('SELECT COUNT(*) AS c FROM temperature_excursion_events').get() as { c: number }).c,
      movements: (h.db.prepare('SELECT COUNT(*) AS c FROM stock_movements').get() as { c: number }).c,
      audits: (h.db.prepare('SELECT COUNT(*) AS c FROM audit_events').get() as { c: number }).c,
    }
    // Inject a failure AFTER the quarantine movement and per-lot write: the excursion audit insert aborts.
    h.db.exec("CREATE TRIGGER test_fail_excursion_audit BEFORE INSERT ON audit_events WHEN NEW.action = 'coldchain.excursion.detected' BEGIN SELECT RAISE(ABORT, 'injected excursion failure'); END;")
    try {
      const failed = await logReading(h, s.stock, loc.id, 12000, { sensorId: 'THERMO-RB' })
      expect(failed.status).toBe(500)
    } finally {
      h.db.exec('DROP TRIGGER test_fail_excursion_audit')
    }
    // Nothing persisted: log, excursion, event, stock movement, audit all rolled back together.
    expect((h.db.prepare('SELECT COUNT(*) AS c FROM temperature_logs').get() as { c: number }).c).toBe(before.logs)
    expect((h.db.prepare('SELECT COUNT(*) AS c FROM temperature_excursions').get() as { c: number }).c).toBe(before.excursions)
    expect((h.db.prepare('SELECT COUNT(*) AS c FROM temperature_excursion_events').get() as { c: number }).c).toBe(before.events)
    expect((h.db.prepare('SELECT COUNT(*) AS c FROM stock_movements').get() as { c: number }).c).toBe(before.movements)
    expect((h.db.prepare('SELECT COUNT(*) AS c FROM audit_events').get() as { c: number }).c).toBe(before.audits)
    expect(stateQty(h.db, lotId, 'saleable')).toBe(20)
    expect(stateQty(h.db, lotId, 'quarantined')).toBe(0)

    // Retry succeeds and quarantines once.
    const ok = await logReading(h, s.stock, loc.id, 12000, { sensorId: 'THERMO-RB' })
    expect(ok.status).toBe(200)
    expect(stateQty(h.db, lotId, 'quarantined')).toBe(20)

    // Two concurrent out-of-range readings (no externalRef): serialised; stock is quarantined exactly once
    // and the second review has zero affected lots rather than double-counting.
    const cold2 = coldProduct(h, 'TEST-COLD-RACE', 'cold', 15)
    const lot2 = cold2.lotIds[0]
    const [r1, r2] = await Promise.all([
      logReading(h, s.stock, loc.id, 12100, { sensorId: 'THERMO-RACE' }),
      logReading(h, s.stock, loc.id, 12200, { sensorId: 'THERMO-RACE' }),
    ])
    expect([r1.status, r2.status]).toEqual([200, 200])
    expect(stateQty(h.db, lot2, 'saleable')).toBe(0)
    expect(stateQty(h.db, lot2, 'quarantined')).toBe(15)
    const raceExcursions = [r1.body.excursion, r2.body.excursion].filter(Boolean)
    expect(raceExcursions).toHaveLength(2)
    expect(raceExcursions.map((e: any) => e.affectedQtyBase).sort((a: number, b: number) => a - b)).toEqual([0, 15])
    expect(auditRows(h, 'inventory.lot.cold_quarantined', lot2)).toHaveLength(1)
    // The zero-affected-lot review can be closed explicitly as no_affected_lots.
    const zeroExc = raceExcursions.find((e: any) => e.affectedLotCount === 0)
    const closed = await request(h.app).post(`/api/temperature-excursions/${zeroExc.id}/resolve`).set(authHeaders(s.pharmacist)).send({ reason: 'No further saleable stock in the affected set' })
    expect(closed.status).toBe(200)
    expect(closed.body).toMatchObject({ status: 'resolved', resolutionDisposition: 'no_affected_lots' })
  })
})

describe('INV-08 reserved-stock coverage (safety review follow-up)', () => {
  it('quarantines reserved holds too: reserved-only lots are affected, a linked sale cannot consume the hold, and expiry/release never returns affected stock to saleable', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'pharmacist', 'cashier', 'stock'])
    const loc = await createLocation(h, s.owner)
    const coldA = coldProduct(h, 'TEST-COLD-HOLD-A', 'cold', 12)
    const coldB = coldProduct(h, 'TEST-COLD-HOLD-B', 'cold', 10)
    const lotA = coldA.lotIds[0]
    const lotB = coldB.lotIds[0]
    const customer = createCustomer(h.db, { name: 'Synthetic Cold Hold Customer' })

    // A: 8 of 12 units held for a ready customer request + 2 units on a generic customer hold.
    // B: all 10 units held for another ready request, so B has saleable 0 / reserved 10.
    const reqA = await createReadyRequest(h, s.cashier, { customerId: customer, productId: coldA.productId, qtyBase: 8 })
    expect(reqA.reservationIds).toHaveLength(1)
    const reqB = await createReadyRequest(h, s.cashier, { customerId: customer, productId: coldB.productId, qtyBase: 10 })
    expect(reqB.reservationIds).toHaveLength(1)
    const generic = await request(h.app).post('/api/reservations').set(authHeaders(s.owner)).send({ lotId: lotA, qtyBase: 2, sourceType: 'customer', sourceId: customer })
    expect(generic.status).toBe(200)
    const genericId = generic.body.reservation.id as string
    expect(stateQty(h.db, lotA, 'saleable')).toBe(2)
    expect(stateQty(h.db, lotA, 'reserved')).toBe(10)
    expect(stateQty(h.db, lotB, 'saleable')).toBe(0)
    expect(stateQty(h.db, lotB, 'reserved')).toBe(10)

    const res = await logReading(h, s.stock, loc.id, 12400, { sensorId: 'THERMO-RESERVED' })
    expect(res.status).toBe(200)
    const exc = res.body.excursion
    expect(exc).toMatchObject({ status: 'pending_review', affectedLotCount: 2, affectedQtyBase: 22, pendingLotCount: 2, pendingQtyBase: 22 })
    const lotAView = exc.lots.find((l: any) => l.lotId === lotA)
    const lotBView = exc.lots.find((l: any) => l.lotId === lotB)
    expect(lotAView).toMatchObject({ qtyBase: 12, saleableQtyBase: 2, reservedQtyBase: 10, disposition: 'pending' })
    expect(lotBView).toMatchObject({ qtyBase: 10, saleableQtyBase: 0, reservedQtyBase: 10, disposition: 'pending' })

    // Reserved-only lot is included: every unit (saleable + reserved) is now quarantined; nothing is reserved or saleable.
    expect(stateQty(h.db, lotA, 'saleable')).toBe(0)
    expect(stateQty(h.db, lotA, 'reserved')).toBe(0)
    expect(stateQty(h.db, lotA, 'quarantined')).toBe(12)
    expect(stateQty(h.db, lotB, 'saleable')).toBe(0)
    expect(stateQty(h.db, lotB, 'reserved')).toBe(0)
    expect(stateQty(h.db, lotB, 'quarantined')).toBe(10)

    // Every active hold was suspended (expired, never consumed), with audit and request reconciliation.
    for (const holdId of [reqA.reservationIds[0], reqB.reservationIds[0], genericId]) {
      const hold = h.db.prepare('SELECT * FROM reservations WHERE id = ?').get(holdId) as any
      expect(hold).toMatchObject({ status: 'expired', consumed_sale_id: null, consumed_at: null })
      expect(hold.released_at).toBeTruthy()
    }
    const reqAAfter = await request(h.app).get(`/api/customer-requests/${reqA.id}`).set(authHeaders(s.owner))
    expect(reqAAfter.body).toMatchObject({ status: 'waiting', readyQtyBase: 0, reservationId: null })
    const reqBAfter = await request(h.app).get(`/api/customer-requests/${reqB.id}`).set(authHeaders(s.owner))
    expect(reqBAfter.body).toMatchObject({ status: 'waiting', readyQtyBase: 0 })
    const reqAHoldAudit = auditRows(h, 'inventory.reservation.expired', reqA.reservationIds[0])
    expect(reqAHoldAudit).toHaveLength(1)
    expect(JSON.parse(reqAHoldAudit[0].after_json)).toMatchObject({ sweepReason: 'cold_chain_excursion', targetState: 'quarantined', quarantineExcursionId: exc.id })
    expect(auditRows(h, 'customer_request.reservation_expired', reqA.id).length).toBeGreaterThanOrEqual(1)
    const events = excursionEvents(h, exc.id)
    expect(events.filter((e) => e.type === 'reservation_quarantined')).toHaveLength(2)
    expect(events.find((e) => e.type === 'reservation_quarantined' && e.lot_id === lotA)).toMatchObject({ qty_base: 10 })
    expect(events.find((e) => e.type === 'reservation_quarantined' && e.lot_id === lotB)).toMatchObject({ qty_base: 10 })

    // (a) A linked sale that would previously have consumed the reserved hold is refused; no invoice, no consumption.
    const bypass = await request(h.app).post('/api/sales').set(authHeaders(s.cashier)).send({
      idempotencyKey: 'inv08-reserved-hold-bypass',
      customerId: customer,
      customerRequestId: reqA.id,
      items: [{ productId: coldA.productId, unitCode: 'tablet', qtyUnits: 4 }],
      tenders: [{ mode: 'cash', amountPaise: 3200, tenderedPaise: 3200 }],
    })
    expect(bypass.status, JSON.stringify(bypass.body)).toBe(409)
    expect(bypass.body.error.code).toBe('INSUFFICIENT_STOCK')
    expect((h.db.prepare('SELECT COUNT(*) AS c FROM sales').get() as { c: number }).c).toBe(0)
    expect(stateQty(h.db, lotA, 'quarantined')).toBe(12)
    // Naming the suspended hold explicitly cannot consume it either: the row is expired due to quarantine.
    const byHold = await request(h.app).post('/api/sales').set(authHeaders(s.cashier)).send({
      idempotencyKey: 'inv08-reserved-hold-explicit',
      reservationIds: [genericId],
      items: [{ productId: coldA.productId, unitCode: 'tablet', qtyUnits: 1 }],
      tenders: [{ mode: 'cash', amountPaise: 800, tenderedPaise: 800 }],
    })
    expect(byHold.status).toBe(409)
    expect(byHold.body.error.code).toBe('RESERVATION_NOT_ACTIVE')

    // (c) Later release/expiry of a suspended hold cannot move affected stock back to saleable.
    const release = await request(h.app).post(`/api/reservations/${genericId}/release`).set(authHeaders(s.owner)).send({ reason: 'Attempt to release while under review' })
    expect(release.status).toBe(409)
    expect(release.body.error.code).toBe('RESERVATION_NOT_ACTIVE')
    const movesBefore = (h.db.prepare('SELECT COUNT(*) AS c FROM stock_movements').get() as { c: number }).c
    const sweep = await request(h.app).post('/api/reservations/expire').set(authHeaders(s.owner)).send({})
    expect(sweep.status).toBe(200)
    expect(sweep.body.expiredIds).toEqual([])
    expect((h.db.prepare('SELECT COUNT(*) AS c FROM stock_movements').get() as { c: number }).c).toBe(movesBefore)
    expect(stateQty(h.db, lotA, 'saleable')).toBe(0)
    expect(stateQty(h.db, lotA, 'quarantined')).toBe(12)
    expect(stateQty(h.db, lotB, 'quarantined')).toBe(10)
    // New holds on an affected lot are rejected while the review is open.
    const newHold = await request(h.app).post('/api/reservations').set(authHeaders(s.owner)).send({ lotId: lotB, qtyBase: 1, sourceType: 'manual' })
    expect(newHold.status).toBe(409)
    expect(newHold.body.error.code).toBe('LOT_UNDER_EXCURSION_REVIEW')

    // Resolving to saleable releases BOTH components (saleable-origin + reserved-origin) to saleable.
    // Suspended holds are not auto-restored: the request stays waiting until a new sale explicitly fulfils it.
    const resolved = await request(h.app).post(`/api/temperature-excursions/${exc.id}/resolve`).set(authHeaders(s.pharmacist)).send({ disposition: 'released_saleable', reason: 'Pharmacist assessed the cold exposure and released the lot' })
    expect(resolved.status).toBe(200)
    expect(stateQty(h.db, lotA, 'saleable')).toBe(12)
    expect(stateQty(h.db, lotA, 'quarantined')).toBe(0)
    expect(stateQty(h.db, lotB, 'saleable')).toBe(10)
    expect(stateQty(h.db, lotB, 'quarantined')).toBe(0)
    const reqAReleased = await request(h.app).get(`/api/customer-requests/${reqA.id}`).set(authHeaders(s.owner))
    expect(reqAReleased.body.status).toBe('waiting')

    // The released stock is usable again through the normal sale path: an explicit request sale bills saleable and completes the request.
    const after = await request(h.app).post('/api/sales').set(authHeaders(s.cashier)).send({
      idempotencyKey: 'inv08-reserved-after-release',
      customerId: customer,
      customerRequestId: reqA.id,
      items: [{ productId: coldA.productId, unitCode: 'tablet', qtyUnits: 8 }],
      tenders: [{ mode: 'cash', amountPaise: 6400, tenderedPaise: 6400 }],
    })
    expect(after.status, JSON.stringify(after.body)).toBe(200)
    expect(stateQty(h.db, lotA, 'saleable')).toBe(4)
    const finalReq = await request(h.app).get(`/api/customer-requests/${reqA.id}`).set(authHeaders(s.owner))
    expect(finalReq.body).toMatchObject({ status: 'completed', fulfilledQtyBase: 8, remainingQtyBase: 0 })
  })

  it('keeps an open-excursion lot unsellable even when saleable stock is added later, and routes a stray hold release/expiry to quarantine (never saleable)', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'pharmacist', 'cashier', 'stock'])
    const loc = await createLocation(h, s.owner)
    const cold = coldProduct(h, 'TEST-COLD-GATE', 'cold', 15)
    const lotId = cold.lotIds[0]
    const storeId = s.owner.body.store.id
    const bd = s.owner.body.store.businessDate
    const ownerId = userId(h, 'owner')
    const now = h.now()

    const res = await logReading(h, s.stock, loc.id, 12400, { sensorId: 'THERMO-GATE' })
    expect(res.status).toBe(200)
    const excId = res.body.excursion.id as string
    expect(stateQty(h.db, lotId, 'quarantined')).toBe(15)

    // Simulate saleable stock being added to the SAME lot while the review is open (e.g. an approved
    // return disposition or adjustment): the eligibility gate must still treat the lot as unsellable.
    appendStockMovement(h.db, {
      storeId, lotId, productId: cold.productId, type: 'return_to_saleable', state: 'saleable', qtyDelta: 5,
      sourceType: 'test', sourceId: null, reason: 'Simulated approved return to saleable while the excursion is open',
      actorUserId: ownerId, businessDate: bd, now,
    })
    expect(stateQty(h.db, lotId, 'saleable')).toBe(5)
    expect(stateQty(h.db, lotId, 'quarantined')).toBe(15)

    const blocked = await request(h.app).post('/api/sales').set(authHeaders(s.cashier)).send(saleBody(cold.productId, 1, 'inv08-gate-normal'))
    expect(blocked.status).toBe(409)
    expect(blocked.body.error.code).toBe('INSUFFICIENT_STOCK')
    // Explicit lot selection gets a clear quarantine error.
    const explicit = await request(h.app).post('/api/sales').set(authHeaders(s.cashier)).send({
      idempotencyKey: 'inv08-gate-explicit',
      items: [{ productId: cold.productId, unitCode: 'tablet', qtyUnits: 1, lots: [{ lotId, qtyBase: 1 }] }],
      tenders: [{ mode: 'cash', amountPaise: 800, tenderedPaise: 800 }],
    })
    expect(explicit.status).toBe(409)
    expect(explicit.body.error.code).toBe('LOT_UNDER_EXCURSION_REVIEW')
    const newHold = await request(h.app).post('/api/reservations').set(authHeaders(s.owner)).send({ lotId, qtyBase: 1, sourceType: 'manual' })
    expect(newHold.status).toBe(409)
    expect(newHold.body.error.code).toBe('LOT_UNDER_EXCURSION_REVIEW')
    expect((h.db.prepare('SELECT COUNT(*) AS c FROM sales').get() as { c: number }).c).toBe(0)

    // A stray active hold on the affected lot (only reachable by bypassing the API gates, so simulated
    // directly) must neither be consumable by a sale nor releasable/expirable into saleable stock.
    const strayId = 'stray-hold-gate'
    h.db
      .prepare("INSERT INTO reservations(id, store_id, lot_id, product_id, qty_base, status, source_type, source_id, expires_at, created_by, created_at) VALUES (?, ?, ?, ?, 2, 'active', 'manual', 'stray', NULL, ?, ?)")
      .run(strayId, storeId, lotId, cold.productId, ownerId, now.toISOString())
    moveStockState(h.db, { storeId, lotId, productId: cold.productId, type: 'reservation', from: 'saleable', to: 'reserved', qtyBase: 2, sourceType: 'reservation', sourceId: strayId, reason: 'Simulated stray hold on affected lot', actorUserId: ownerId, businessDate: bd, now })
    expect(stateQty(h.db, lotId, 'saleable')).toBe(3)
    expect(stateQty(h.db, lotId, 'reserved')).toBe(2)
    const explicitHoldSale = await request(h.app).post('/api/sales').set(authHeaders(s.cashier)).send({
      idempotencyKey: 'inv08-gate-hold',
      reservationIds: [strayId],
      items: [{ productId: cold.productId, unitCode: 'tablet', qtyUnits: 1 }],
      tenders: [{ mode: 'cash', amountPaise: 800, tenderedPaise: 800 }],
    })
    expect(explicitHoldSale.status).toBe(409)
    expect(explicitHoldSale.body.error.code).toBe('LOT_UNDER_EXCURSION_REVIEW')
    expect(stateQty(h.db, lotId, 'reserved')).toBe(2)

    const rel = await request(h.app).post(`/api/reservations/${strayId}/release`).set(authHeaders(s.owner)).send({ reason: 'Release stray hold while review is open' })
    expect(rel.status).toBe(200)
    expect(rel.body.balances).toMatchObject({ saleable: 3, reserved: 0, quarantined: 17 })
    expect(JSON.parse(auditRows(h, 'inventory.reservation.released', strayId)[0].after_json)).toMatchObject({ targetState: 'quarantined', sweepReason: 'cold_chain_excursion' })

    // A second stray hold that elapses while the review is open is swept to quarantine, not saleable.
    const stray2 = 'stray-hold-expired'
    h.db
      .prepare("INSERT INTO reservations(id, store_id, lot_id, product_id, qty_base, status, source_type, source_id, expires_at, created_by, created_at) VALUES (?, ?, ?, ?, 2, 'active', 'manual', 'stray', ?, ?, ?)")
      .run(stray2, storeId, lotId, cold.productId, new Date(now.getTime() - 60_000).toISOString(), ownerId, now.toISOString())
    moveStockState(h.db, { storeId, lotId, productId: cold.productId, type: 'reservation', from: 'saleable', to: 'reserved', qtyBase: 2, sourceType: 'reservation', sourceId: stray2, reason: 'Simulated stray expiring hold on affected lot', actorUserId: ownerId, businessDate: bd, now })
    expect(stateQty(h.db, lotId, 'saleable')).toBe(1)
    expect(stateQty(h.db, lotId, 'reserved')).toBe(2)
    const sweep = await request(h.app).post('/api/reservations/expire').set(authHeaders(s.owner)).send({})
    expect(sweep.status).toBe(200)
    expect(sweep.body.expiredIds).toContain(stray2)
    expect(h.db.prepare('SELECT * FROM reservations WHERE id = ?').get(stray2)).toMatchObject({ status: 'expired', consumed_sale_id: null })
    expect(JSON.parse(auditRows(h, 'inventory.reservation.expired', stray2)[0].after_json)).toMatchObject({ sweepReason: 'cold_chain_excursion', targetState: 'quarantined', quarantineExcursionId: excId })
    expect(stateQty(h.db, lotId, 'saleable')).toBe(1)
    expect(stateQty(h.db, lotId, 'reserved')).toBe(0)
    expect(stateQty(h.db, lotId, 'quarantined')).toBe(19)

    // Resolve the excursion: exactly its 15-unit snapshot returns to saleable. The 4 stray-routed units
    // stay quarantined (never auto-saleable) and remain available to the existing quarantine release flow.
    const resolved = await request(h.app).post(`/api/temperature-excursions/${excId}/resolve`).set(authHeaders(s.pharmacist)).send({ disposition: 'released_saleable', reason: 'Pharmacist assessed the excursion and released the affected stock' })
    expect(resolved.status).toBe(200)
    expect(stateQty(h.db, lotId, 'saleable')).toBe(16)
    expect(stateQty(h.db, lotId, 'quarantined')).toBe(4)
    // With the review closed the lot is sellable again through the normal path.
    const sale = await request(h.app).post('/api/sales').set(authHeaders(s.cashier)).send(saleBody(cold.productId, 1, 'inv08-gate-after-resolve'))
    expect(sale.status).toBe(200)
    expect(stateQty(h.db, lotId, 'saleable')).toBe(15)
  })
})

describe('INV-08 architecture-review probes: reserved holds, pooled quarantine, gates and DB immutability', () => {
  it('reviewer probes: 5 reserved + 15 saleable → affected 20; fully held 20 → affected 20; no hold can be sold or released', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'pharmacist', 'cashier', 'stock'])
    const loc = await createLocation(h, s.owner)

    // Probe 1: 15 saleable + 5 reserved on the same lot.
    const p1 = coldProduct(h, 'TEST-COLD-PROBE1', 'cold', 20)
    const lot1 = p1.lotIds[0]
    const customer1 = createCustomer(h.db, { name: 'Probe One Customer' })
    const req1 = await createReadyRequest(h, s.cashier, { customerId: customer1, productId: p1.productId, qtyBase: 5 })
    expect(stateQty(h.db, lot1, 'saleable')).toBe(15)
    expect(stateQty(h.db, lot1, 'reserved')).toBe(5)
    const res1 = await logReading(h, s.stock, loc.id, 12400, { sensorId: 'PROBE-1' })
    expect(res1.status).toBe(200)
    expect(res1.body.excursion).toMatchObject({ status: 'pending_review', affectedLotCount: 1, affectedQtyBase: 20, pendingQtyBase: 20 })
    expect(res1.body.excursion.lots[0]).toMatchObject({ lotId: lot1, qtyBase: 20, saleableQtyBase: 15, reservedQtyBase: 5 })
    expect(stateQty(h.db, lot1, 'saleable')).toBe(0)
    expect(stateQty(h.db, lot1, 'reserved')).toBe(0)
    expect(stateQty(h.db, lot1, 'quarantined')).toBe(20)
    const hold1 = h.db.prepare('SELECT * FROM reservations WHERE id = ?').get(req1.reservationIds[0]) as any
    expect(hold1).toMatchObject({ status: 'expired', consumed_sale_id: null })
    expect((await request(h.app).get(`/api/customer-requests/${req1.id}`).set(authHeaders(s.owner))).body).toMatchObject({ status: 'waiting', readyQtyBase: 0 })
    const sale1 = await request(h.app).post('/api/sales').set(authHeaders(s.cashier)).send({
      idempotencyKey: 'inv08-probe1-sale', customerId: customer1, customerRequestId: req1.id,
      items: [{ productId: p1.productId, unitCode: 'tablet', qtyUnits: 1 }],
      tenders: [{ mode: 'cash', amountPaise: 800, tenderedPaise: 800 }],
    })
    expect(sale1.status).toBe(409)
    expect((h.db.prepare('SELECT COUNT(*) AS c FROM sales').get() as { c: number }).c).toBe(0)

    // Probe 2: fully held lot — saleable 0 / reserved 20 → affected qty 20 (not 0).
    const p2 = coldProduct(h, 'TEST-COLD-PROBE2', 'cold', 20)
    const lot2 = p2.lotIds[0]
    const customer2 = createCustomer(h.db, { name: 'Probe Two Customer' })
    const req2 = await createReadyRequest(h, s.cashier, { customerId: customer2, productId: p2.productId, qtyBase: 20 })
    expect(stateQty(h.db, lot2, 'saleable')).toBe(0)
    expect(stateQty(h.db, lot2, 'reserved')).toBe(20)
    const res2 = await logReading(h, s.stock, loc.id, 12500, { sensorId: 'PROBE-2' })
    expect(res2.status).toBe(200)
    expect(res2.body.excursion).toMatchObject({ status: 'pending_review', affectedLotCount: 1, affectedQtyBase: 20 })
    expect(res2.body.excursion.lots[0]).toMatchObject({ lotId: lot2, qtyBase: 20, saleableQtyBase: 0, reservedQtyBase: 20 })
    expect(stateQty(h.db, lot2, 'saleable')).toBe(0)
    expect(stateQty(h.db, lot2, 'reserved')).toBe(0)
    expect(stateQty(h.db, lot2, 'quarantined')).toBe(20)
    // Release endpoint on the suspended hold → 409; the hold can never turn into saleable stock.
    const releaseHold = await request(h.app).post(`/api/reservations/${req2.reservationIds[0]}/release`).set(authHeaders(s.owner)).send({ reason: 'probe release' })
    expect(releaseHold.status).toBe(409)
    expect(releaseHold.body.error.code).toBe('RESERVATION_NOT_ACTIVE')
    const sale2 = await request(h.app).post('/api/sales').set(authHeaders(s.cashier)).send({
      idempotencyKey: 'inv08-probe2-sale', customerId: customer2, customerRequestId: req2.id,
      items: [{ productId: p2.productId, unitCode: 'tablet', qtyUnits: 1 }],
      tenders: [{ mode: 'cash', amountPaise: 800, tenderedPaise: 800 }],
    })
    expect(sale2.status).toBe(409)
    expect(sale2.body.error.code).toBe('INSUFFICIENT_STOCK')
    expect(stateQty(h.db, lot2, 'saleable')).toBe(0)
    expect(stateQty(h.db, lot2, 'quarantined')).toBe(20)
    expect((h.db.prepare('SELECT COUNT(*) AS c FROM sales').get() as { c: number }).c).toBe(0)

    // Both excursions release their full total (saleable + reserved origin) after pharmacist review.
    for (const exc of [res1.body.excursion, res2.body.excursion]) {
      const resolved = await request(h.app).post(`/api/temperature-excursions/${exc.id}/resolve`).set(authHeaders(s.pharmacist)).send({ disposition: 'released_saleable', reason: 'Probe lot released after pharmacist assessment' })
      expect(resolved.status).toBe(200)
    }
    expect(stateQty(h.db, lot1, 'saleable')).toBe(20)
    expect(stateQty(h.db, lot1, 'quarantined')).toBe(0)
    expect(stateQty(h.db, lot2, 'saleable')).toBe(20)
    expect(stateQty(h.db, lot2, 'quarantined')).toBe(0)
  })

  it('blocks void and stock-count variance while the lot is under review, refuses quote/explicit-lot sale, and allows them after release', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'pharmacist', 'cashier', 'stock'])
    const loc = await createLocation(h, s.owner)
    const cold = coldProduct(h, 'TEST-COLD-VOID', 'cold', 20)
    const lotId = cold.lotIds[0]

    // Sell 4 units first (saleable 16). Then snapshot a product stock count with a variance (-1).
    const sale = await request(h.app).post('/api/sales').set(authHeaders(s.cashier)).send(saleBody(cold.productId, 4, 'inv08-void-pre-sale'))
    expect(sale.status).toBe(200)
    const saleId = sale.body.sale.id as string
    expect(stateQty(h.db, lotId, 'saleable')).toBe(16)
    const createdCount = await request(h.app).post('/api/stock-counts').set(authHeaders(s.stock)).send({ scopeType: 'product', productId: cold.productId, note: 'INV-08 count while review pending' })
    expect(createdCount.status).toBe(200)
    const countId = createdCount.body.id as string
    expect(createdCount.body.lines[0]).toMatchObject({ lotId, expectedBase: 16 })
    const patchedCount = await request(h.app).patch(`/api/stock-counts/${countId}/lines`).set(authHeaders(s.stock)).send({ lines: [{ lotId, observedBase: 15, note: 'Shrinkage observed' }] })
    expect(patchedCount.status).toBe(200)
    const submittedCount = await request(h.app).post(`/api/stock-counts/${countId}/submit`).set(authHeaders(s.stock)).send({})
    expect(submittedCount.status).toBe(200)

    const exc = (await logReading(h, s.stock, loc.id, 12400, { sensorId: 'THERMO-VOID' })).body.excursion
    expect(stateQty(h.db, lotId, 'quarantined')).toBe(16)
    expect(stateQty(h.db, lotId, 'saleable')).toBe(0)

    // Quote path: normal FEFO quote and explicit-lot quote both refuse; no allocation.
    const normalQuote = await request(h.app).post('/api/sales/quote').set(authHeaders(s.cashier)).send({ items: [{ productId: cold.productId, unitCode: 'tablet', qtyUnits: 1 }] })
    expect(normalQuote.status).toBe(409)
    expect(normalQuote.body.error.code).toBe('INSUFFICIENT_STOCK')
    const explicitQuote = await request(h.app).post('/api/sales/quote').set(authHeaders(s.cashier)).send({ items: [{ productId: cold.productId, unitCode: 'tablet', qtyUnits: 1, lots: [{ lotId, qtyBase: 1 }] }] })
    expect(explicitQuote.status).toBe(409)
    expect(explicitQuote.body.error.code).toBe('LOT_UNDER_EXCURSION_REVIEW')

    // voidSale: blocked before any write (no void row, sale stays posted, no saleable restock).
    const voided = await request(h.app).post(`/api/sales/${saleId}/void`).set(authHeaders(s.owner)).send({ idempotencyKey: 'inv08-void-blocked', reason: 'Customer cancelled while review open' })
    expect(voided.status).toBe(409)
    expect(voided.body.error.code).toBe('LOT_UNDER_EXCURSION_REVIEW')
    expect((h.db.prepare('SELECT COUNT(*) AS c FROM sale_voids').get() as { c: number }).c).toBe(0)
    expect((h.db.prepare('SELECT status FROM sales WHERE id = ?').get(saleId) as { status: string }).status).toBe('posted')
    expect(stateQty(h.db, lotId, 'saleable')).toBe(0)

    // approveStockCount: variance adjustment blocked; count stays submitted, no adjustment movement.
    const approve = await request(h.app).post(`/api/stock-counts/${countId}/approve`).set(authHeaders(s.pharmacist)).send({ reason: 'Counted one less' })
    expect(approve.status).toBe(409)
    expect(approve.body.error.code).toBe('LOT_UNDER_EXCURSION_REVIEW')
    expect((h.db.prepare('SELECT status FROM stock_counts WHERE id = ?').get(countId) as { status: string }).status).toBe('submitted')
    expect((h.db.prepare("SELECT COUNT(*) AS c FROM stock_movements WHERE type = 'count_adjustment'").get() as { c: number }).c).toBe(0)

    // After the pharmacist releases the lot to saleable, void is allowed again and restores the 4 units.
    const rel = await request(h.app).post(`/api/temperature-excursions/${exc.id}/lots/${lotId}/disposition`).set(authHeaders(s.pharmacist)).send({ disposition: 'released_saleable', reason: 'Pharmacist released the lot' })
    expect(rel.status).toBe(200)
    expect(stateQty(h.db, lotId, 'saleable')).toBe(16)
    const voidAfter = await request(h.app).post(`/api/sales/${saleId}/void`).set(authHeaders(s.owner)).send({ idempotencyKey: 'inv08-void-after-release', reason: 'Customer cancelled after review release' })
    expect(voidAfter.status).toBe(200)
    expect(stateQty(h.db, lotId, 'saleable')).toBe(20)
    expect((h.db.prepare('SELECT status FROM sales WHERE id = ?').get(saleId) as { status: string }).status).toBe('voided')
  })

  it('pooled quarantine holds: mixed manual quarantine + excursion limits manual release; supplier-return ops are blocked while pending; supplier_return is a real hold consumed only by supplier-return dispatch', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'pharmacist', 'cashier', 'stock'])
    const loc = await createLocation(h, s.owner)

    // --- Mixed manual quarantine (5) + excursion (15) on one lot: quarantined 20, pending hold 15, free 5.
    const cold = coldProduct(h, 'TEST-COLD-POOL', 'cold', 20)
    const lotId = cold.lotIds[0]
    const manualQ = await request(h.app).post(`/api/inventory/lots/${lotId}/quarantine`).set(authHeaders(s.stock)).send({ qtyBase: 5, reason: 'Damaged strip set aside' })
    expect(manualQ.status).toBe(200)
    expect(stateQty(h.db, lotId, 'saleable')).toBe(15)
    expect(stateQty(h.db, lotId, 'quarantined')).toBe(5)
    const exc = (await logReading(h, s.stock, loc.id, 12400, { sensorId: 'THERMO-POOL' })).body.excursion
    expect(exc).toMatchObject({ status: 'pending_review', affectedQtyBase: 15, pendingQtyBase: 15 })
    expect(stateQty(h.db, lotId, 'saleable')).toBe(0)
    expect(stateQty(h.db, lotId, 'quarantined')).toBe(20)
    // Manual release 6 > free 5 → 409; only the 5 free manual-quarantine units may be released.
    const overRelease = await request(h.app).post(`/api/inventory/lots/${lotId}/quarantine/release`).set(authHeaders(s.owner)).send({ qtyBase: 6, reason: 'Try to release held stock' })
    expect(overRelease.status).toBe(409)
    expect(overRelease.body.error.code).toBe('QUARANTINE_HELD_BY_EXCURSION')
    expect(overRelease.body.error.details).toMatchObject({ quarantinedQtyBase: 20, pendingExcursionQtyBase: 15, totalHeldQtyBase: 15, freeQtyBase: 5 })
    expect(stateQty(h.db, lotId, 'quarantined')).toBe(20)
    const freeRelease = await request(h.app).post(`/api/inventory/lots/${lotId}/quarantine/release`).set(authHeaders(s.owner)).send({ qtyBase: 5, reason: 'Release only the free manual quarantine' })
    expect(freeRelease.status).toBe(200)
    expect(stateQty(h.db, lotId, 'quarantined')).toBe(15)
    expect(stateQty(h.db, lotId, 'saleable')).toBe(5)
    const oneMore = await request(h.app).post(`/api/inventory/lots/${lotId}/quarantine/release`).set(authHeaders(s.owner)).send({ qtyBase: 1, reason: 'Cannot release held stock' })
    expect(oneMore.status).toBe(409)
    expect(stateQty(h.db, lotId, 'quarantined')).toBe(15)
    // Resolve the excursion as released_saleable: its 15-unit hold is released; the 5 free manual units are already saleable.
    const resolvePool = await request(h.app).post(`/api/temperature-excursions/${exc.id}/resolve`).set(authHeaders(s.pharmacist)).send({ disposition: 'released_saleable', reason: 'Pooled quarantine released after assessment' })
    expect(resolvePool.status).toBe(200)
    expect(stateQty(h.db, lotId, 'saleable')).toBe(20)
    expect(stateQty(h.db, lotId, 'quarantined')).toBe(0)
    // Take the first (class-matched) lot out of the cold class so the next excursion on this location
    // targets only the explicitly assigned supplier-return lot below.
    h.db.prepare("UPDATE product_rules SET storage_class = 'room' WHERE product_id = ?").run(cold.productId)

    // --- Supplier-return flow with a cold lot: draft before excursion, blocked ops while pending, supplier_return hold, dispatch consumes it.
    const supplierId = createSupplier(h, { code: 'COLD-SUP', name: 'Synthetic Cold Supplier', returnWindowDays: 30, termsVerified: true })
    const productId = createProduct(h, { sku: 'TEST-COLD-SR', name: 'Cold Supplier Return Product', packSize: 10, purchaseFactor: 10 })
    const purchase = addPurchase(h, { supplierId, totalPaise: 20 * 5000, lines: [{ productId, qtyBase: 20, batchNo: 'COLD-SR-B1', expiryDate: '2027-06-30' }] })
    const srLot = addLot(h, { productId, supplierId, purchaseId: purchase.purchaseId, purchaseLineId: purchase.lineIds[0], batchNo: 'COLD-SR-B1', expiryDate: '2027-06-30', qtyBase: 20, costPaisePerBase: 5000 })
    const assign = await request(h.app).patch(`/api/inventory/lots/${srLot}/storage-location`).set(authHeaders(s.stock)).send({ storageLocationId: loc.id })
    expect(assign.status).toBe(200)
    expect(stateQty(h.db, srLot, 'saleable')).toBe(20)

    // Draft before the excursion: holds 4 units (saleable 16, quarantined 4, draft hold 4).
    const draftBefore = await request(h.app).post('/api/supplier-returns').set(authHeaders(s.stock)).send({ lotId: srLot, qtyBase: 4, reason: 'expiry', notes: 'Pre-existing supplier return draft' })
    expect(draftBefore.status).toBe(200)
    const draftBeforeId = draftBefore.body.id as string
    expect(stateQty(h.db, srLot, 'saleable')).toBe(16)
    expect(stateQty(h.db, srLot, 'quarantined')).toBe(4)

    const srExc = (await logReading(h, s.stock, loc.id, 12600, { sensorId: 'THERMO-SR' })).body.excursion
    expect(srExc).toMatchObject({ status: 'pending_review', affectedQtyBase: 16, pendingQtyBase: 16 })
    expect(stateQty(h.db, srLot, 'saleable')).toBe(0)
    expect(stateQty(h.db, srLot, 'quarantined')).toBe(20)

    // While pending: supplier-return create/update/dispatch/cancel are refused; manual release also refused.
    expect((await request(h.app).post('/api/supplier-returns').set(authHeaders(s.stock)).send({ lotId: srLot, qtyBase: 1, reason: 'expiry' })).status).toBe(409)
    const dispatchPending = await request(h.app).post(`/api/supplier-returns/${draftBeforeId}/dispatch`).set(authHeaders(s.stock)).send({})
    expect(dispatchPending.status).toBe(409)
    expect(dispatchPending.body.error.code).toBe('LOT_UNDER_EXCURSION_REVIEW')
    const cancelPending = await request(h.app).post(`/api/supplier-returns/${draftBeforeId}/cancel`).set(authHeaders(s.stock)).send({ reason: 'try cancel while pending' })
    expect(cancelPending.status).toBe(409)
    expect(cancelPending.body.error.code).toBe('LOT_UNDER_EXCURSION_REVIEW')
    const updatePending = await request(h.app).patch(`/api/supplier-returns/${draftBeforeId}`).set(authHeaders(s.stock)).send({ qtyBase: 3 })
    expect(updatePending.status).toBe(409)
    expect(updatePending.body.error.code).toBe('LOT_UNDER_EXCURSION_REVIEW')
    expect(stateQty(h.db, srLot, 'quarantined')).toBe(20)
    expect(stateQty(h.db, srLot, 'returned')).toBe(0)

    // Resolve as supplier_return: the excursion's 16-unit pending hold becomes a real supplier-return hold.
    const resolvedSr = await request(h.app).post(`/api/temperature-excursions/${srExc.id}/resolve`).set(authHeaders(s.pharmacist)).send({ disposition: 'supplier_return', reason: 'Return the affected 16 units to the supplier under a cold-chain claim' })
    expect(resolvedSr.status).toBe(200)
    expect(resolvedSr.body).toMatchObject({ status: 'resolved', resolutionDisposition: 'supplier_return' })
    expect(stateQty(h.db, srLot, 'quarantined')).toBe(20)
    // Manual release of even 1 unit is blocked: 16 supplier-return-disposition hold + 4 draft hold.
    const releaseHeld = await request(h.app).post(`/api/inventory/lots/${srLot}/quarantine/release`).set(authHeaders(s.owner)).send({ qtyBase: 1, reason: 'Try to undo supplier_return disposition' })
    expect(releaseHeld.status).toBe(409)
    expect(releaseHeld.body.error.code).toBe('QUARANTINE_HELD_BY_EXCURSION')
    expect(stateQty(h.db, srLot, 'quarantined')).toBe(20)

    // Dispatch the pre-existing draft (4): returned 4, quarantined 16, saleable 0.
    const dispatchBefore = await request(h.app).post(`/api/supplier-returns/${draftBeforeId}/dispatch`).set(authHeaders(s.stock)).send({})
    expect(dispatchBefore.status).toBe(200)
    expect(stateQty(h.db, srLot, 'quarantined')).toBe(16)
    expect(stateQty(h.db, srLot, 'returned')).toBe(4)
    expect(stateQty(h.db, srLot, 'saleable')).toBe(0)

    // A new supplier return now consumes the supplier_return disposition hold: 16 units, linked qty 16.
    const draftHeld = await request(h.app).post('/api/supplier-returns').set(authHeaders(s.stock)).send({ lotId: srLot, qtyBase: 16, reason: 'expiry', notes: 'Return affected units under cold-chain claim' })
    expect(draftHeld.status, JSON.stringify(draftHeld.body)).toBe(200)
    const draftHeldId = draftHeld.body.id as string
    expect((h.db.prepare('SELECT excursion_hold_qty, qty_base FROM supplier_returns WHERE id = ?').get(draftHeldId) as any)).toMatchObject({ excursion_hold_qty: 16, qty_base: 16 })
    expect(stateQty(h.db, srLot, 'quarantined')).toBe(16)
    expect(stateQty(h.db, srLot, 'saleable')).toBe(0)
    // Even after the hold is linked, generic release cannot touch the draft-held units (free 0).
    const releaseDraftHeld = await request(h.app).post(`/api/inventory/lots/${srLot}/quarantine/release`).set(authHeaders(s.owner)).send({ qtyBase: 1, reason: 'Try to release draft-held units' })
    expect(releaseDraftHeld.status).toBe(409)
    expect(releaseDraftHeld.body.error.code).toBe('QUARANTINE_HELD_BY_EXCURSION')

    // Dispatch consumes the remaining 16: returned 20 total, quarantined 0, saleable never increased.
    const dispatchHeld = await request(h.app).post(`/api/supplier-returns/${draftHeldId}/dispatch`).set(authHeaders(s.stock)).send({})
    expect(dispatchHeld.status).toBe(200)
    expect(stateQty(h.db, srLot, 'returned')).toBe(20)
    expect(stateQty(h.db, srLot, 'quarantined')).toBe(0)
    expect(stateQty(h.db, srLot, 'saleable')).toBe(0)
    // No supplier-return-led movement ever put stock back into saleable on this lot after the initial draft.
    const saleableOut = (h.db.prepare("SELECT COALESCE(SUM(qty_delta), 0) AS q FROM stock_movements WHERE lot_id = ? AND state = 'saleable' AND source_type = 'supplier_return'").get(srLot) as { q: number }).q
    expect(Number(saleableOut)).toBe(-4)
  })

  it('blocks sale-return saleable/disposed dispositions while the lot is under an excursion, then allows the free return to be dispositioned after release', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'pharmacist', 'cashier', 'stock'])
    const loc = await createLocation(h, s.owner)
    const cold = coldProduct(h, 'TEST-COLD-RET', 'cold', 20)
    const lotId = cold.lotIds[0]

    const sale = await request(h.app).post('/api/sales').set(authHeaders(s.cashier)).send(saleBody(cold.productId, 4, 'inv08-return-pre-sale'))
    expect(sale.status).toBe(200)
    const saleId = sale.body.sale.id as string
    const saleLineId = (h.db.prepare('SELECT id FROM sale_lines WHERE sale_id = ? LIMIT 1').get(saleId) as { id: string }).id
    const ret = await request(h.app).post(`/api/sales/${saleId}/returns`).set(authHeaders(s.cashier)).send({ idempotencyKey: 'inv08-return-pre', items: [{ saleLineId, qtyBase: 2 }], reason: 'Damaged strip', refundMode: 'cash' })
    expect(ret.status).toBe(200)
    const returnId = ret.body.return.id as string
    expect(stateQty(h.db, lotId, 'saleable')).toBe(16)
    expect(stateQty(h.db, lotId, 'quarantined')).toBe(2)
    const returnLotId = (h.db.prepare('SELECT id FROM sale_return_lots WHERE return_id = ? LIMIT 1').get(returnId) as { id: string }).id

    // Excursion on the remaining saleable 16: quarantined 18, pending hold 16, return quarantine 2 is free but blocked conservatively.
    const exc = (await logReading(h, s.stock, loc.id, 12400, { sensorId: 'THERMO-RET' })).body.excursion
    expect(exc).toMatchObject({ affectedQtyBase: 16 })
    expect(stateQty(h.db, lotId, 'saleable')).toBe(0)
    expect(stateQty(h.db, lotId, 'quarantined')).toBe(18)

    for (const decision of ['saleable', 'disposed'] as const) {
      const blocked = await request(h.app).post(`/api/returns/${returnId}/dispositions`).set(authHeaders(s.pharmacist)).send({ returnLotId, decision, reason: 'Try disposition while excursion pending' })
      expect(blocked.status).toBe(409)
      expect(blocked.body.error.code).toBe('QUARANTINE_HELD_BY_EXCURSION')
    }
    expect((h.db.prepare('SELECT disposition FROM sale_return_lots WHERE id = ?').get(returnLotId) as { disposition: string }).disposition).toBe('quarantined')
    expect((h.db.prepare('SELECT COUNT(*) AS c FROM stock_movements WHERE type = ?').get('return_disposition') as { c: number }).c).toBe(0)

    // Release the excursion's 16; the return's 2 units remain quarantined and free → disposition to saleable now succeeds.
    const rel = await request(h.app).post(`/api/temperature-excursions/${exc.id}/lots/${lotId}/disposition`).set(authHeaders(s.pharmacist)).send({ disposition: 'released_saleable', reason: 'Released after pharmacist assessment' })
    expect(rel.status).toBe(200)
    expect(stateQty(h.db, lotId, 'saleable')).toBe(16)
    expect(stateQty(h.db, lotId, 'quarantined')).toBe(2)
    const disposition = await request(h.app).post(`/api/returns/${returnId}/dispositions`).set(authHeaders(s.pharmacist)).send({ returnLotId, decision: 'saleable', reason: 'Sealed strip returned intact' })
    expect(disposition.status).toBe(200)
    expect(stateQty(h.db, lotId, 'saleable')).toBe(18)
    expect(stateQty(h.db, lotId, 'quarantined')).toBe(0)
  })

  it('protects temperature_logs measured/identity columns and DELETE at DB level while still allowing the supersede link', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'stock'])
    const loc = await createLocation(h, s.owner)
    const cold = coldProduct(h, 'TEST-COLD-TRIGGER', 'cold', 10)
    const lotId = cold.lotIds[0]
    const res = await logReading(h, s.stock, loc.id, 12400, { sensorId: 'THERMO-TRIG' })
    expect(res.status).toBe(200)
    const logId = res.body.log.id as string
    const excId = res.body.excursion.id as string
    // Direct SQL tampering with measured/identity columns aborts.
    expect(() => h.db.prepare('UPDATE temperature_logs SET temp_milli_c = 5000 WHERE id = ?').run(logId)).toThrow(/immutable|temperature_logs/)
    expect(() => h.db.prepare('UPDATE temperature_logs SET sensor_id = ? WHERE id = ?').run('TAMPER', logId)).toThrow(/immutable|temperature_logs/)
    expect(() => h.db.prepare('UPDATE temperature_logs SET operator_user_id = ? WHERE id = ?').run('someone-else', logId)).toThrow(/immutable|temperature_logs/)
    expect(() => h.db.prepare('UPDATE temperature_logs SET observed_at = ? WHERE id = ?').run('2026-12-01T00:00:00.000Z', logId)).toThrow(/immutable|temperature_logs/)
    expect(() => h.db.prepare('DELETE FROM temperature_logs WHERE id = ?').run(logId)).toThrow(/append-only|temperature_logs/)
    // The append-only excursion event triggers also abort tampering.
    expect(() => h.db.prepare('DELETE FROM temperature_excursion_events WHERE excursion_id = ?').run(excId)).toThrow(/append-only/)
    expect(() => h.db.prepare("UPDATE temperature_excursion_events SET reason = 'tampered' WHERE excursion_id = ?").run(excId)).toThrow(/append-only/)
    // The legitimate supersede path still works: correction inserts a new row and updates only status/superseded link/reason.
    const corrected = await request(h.app).post(`/api/temperature-logs/${logId}/correct`).set(authHeaders(s.stock)).send({ tempMilliC: 5000, reason: 'Thermometer reset before reading' })
    expect(corrected.status).toBe(200)
    expect((h.db.prepare('SELECT status, superseded_by_log_id, temp_milli_c, correction_reason FROM temperature_logs WHERE id = ?').get(logId) as any)).toMatchObject({ status: 'superseded', superseded_by_log_id: corrected.body.log.id, temp_milli_c: 12400 })
    expect(stateQty(h.db, lotId, 'quarantined')).toBe(10) // correction did not auto-release
  })
})
