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
import { createTestProduct, stateQty, type TestProduct } from './sales-fixtures'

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
