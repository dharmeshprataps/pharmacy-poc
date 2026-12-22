import { afterEach, describe, expect, it } from 'vitest'
import request from 'supertest'
import { DEMO, authHeaders, login, makeHarness, type TestHarness } from '../helpers/app'
import { newId } from '../../src/server/db'
import { resolveSaleUnit } from '../../src/server/services/catalog'
import { planSaleAllocations } from '../../src/server/services/inventory-core'

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})

async function freshHarness(): Promise<TestHarness> {
  const h = makeHarness()
  cleanups.push(h.close)
  return h
}

function productBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    skuCode: 'DEMO-A-10',
    name: 'Demo A 10mg',
    brand: 'Demo',
    genericName: 'Synthetic active ingredient',
    composition: [{ ingredient: 'Synthetic active ingredient', strength: '10 mg' }],
    strength: '10 mg',
    dosageForm: 'Tablet',
    route: 'Oral',
    releaseType: 'Immediate',
    manufacturer: 'Demo Labs Pvt Ltd (synthetic)',
    packSizeBase: 10,
    packLabel: 'Strip of 10 tablets',
    baseUnitLabel: 'tablet',
    boxesPerCase: 10,
    barcode: '8901111111111',
    category: 'Analgesic',
    defaultRack: 'D-10',
    splittable: true,
    rule: { hsn: '30049099', gstRateBp: 1200, schedule: 'otc', classificationVerified: true, source: 'synthetic fixture', storageClass: 'room' },
    aliases: ['Demo-A alias'],
    ...overrides,
  }
}

async function createProduct(h: TestHarness, owner: { cookie: string; csrf?: string }, overrides: Record<string, unknown> = {}) {
  const res = await request(h.app).post('/api/products').set(authHeaders(owner)).send(productBody(overrides))
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  return res.body as { product: { id: string; skuCode: string; name: string; version: number; status: string; barcode: string | null; packSizeBase: number }; units: Array<{ code: string; factorToBase: number; canSell: boolean; canPurchase: boolean }>; rules: Array<{ id: string; gstRateBp: number; schedule: string }> }
}

function productIdBySku(h: TestHarness, sku: string): string {
  return (h.db.prepare('SELECT id FROM products WHERE sku_code = ?').get(sku) as { id: string }).id
}

function insertHistoricSale(h: TestHarness, productId: string, snapshot: Record<string, unknown>): { saleId: string; lineId: string } {
  const storeId = (h.db.prepare('SELECT id FROM stores').get() as { id: string }).id
  const ownerId = (h.db.prepare("SELECT id FROM users WHERE username = 'owner'").get() as { id: string }).id
  const saleId = newId()
  const lineId = newId()
  const ts = h.now().toISOString()
  h.db
    .prepare(
      `INSERT INTO sales(id, store_id, invoice_series, invoice_number, invoice_no, status, business_date, sold_at, customer_snapshot_json, seller_snapshot_json, created_by, created_at)
       VALUES (?, ?, 'MAIN', 9001, 'T-9001', 'posted', '2026-12-22', ?, '{"name":"Walk-in"}', '{}', ?, ?)`,
    )
    .run(saleId, storeId, ts, ownerId, ts)
  h.db
    .prepare(
      `INSERT INTO sale_lines(id, sale_id, line_no, product_id, product_snapshot_json, unit_code, qty_units, qty_base, created_at)
       VALUES (?, ?, 1, ?, ?, 'pack', 1, 10, ?)`,
    )
    .run(lineId, saleId, productId, JSON.stringify(snapshot), ts)
  return { saleId, lineId }
}

describe('MD-01 canonical product variants, barcode ambiguity and historic snapshots', () => {
  it('keeps different strengths and packs as separate IDs and rejects silent barcode merging', async () => {
    const h = await freshHarness()
    const owner = await login(h.app, ...DEMO.owner)
    const a10 = await createProduct(h, owner)
    const a20 = await createProduct(h, owner, {
      skuCode: 'DEMO-A-20',
      name: 'Demo A 20mg',
      strength: '20 mg',
      packSizeBase: 20,
      packLabel: 'Strip of 20 tablets',
      barcode: '8901111111112',
    })
    expect(a10.product.id).not.toBe(a20.product.id)
    expect(a10.product.skuCode).toBe('DEMO-A-10')
    expect(a20.product.packSizeBase).toBe(20)
    const detail10 = await request(h.app).get(`/api/products/${a10.product.id}`).set(authHeaders(owner))
    const detail20 = await request(h.app).get(`/api/products/${a20.product.id}`).set(authHeaders(owner))
    expect(detail10.body.product.strength).toBe('10 mg')
    expect(detail20.body.product.strength).toBe('20 mg')
    expect(detail10.body.units.find((u: { factorToBase: number }) => u.factorToBase === 10)).toBeTruthy()
    expect(detail20.body.units.find((u: { factorToBase: number }) => u.factorToBase === 20)).toBeTruthy()

    // Duplicate SKU is a conflict, not a silent overwrite.
    const dupSku = await request(h.app).post('/api/products').set(authHeaders(owner)).send(productBody({ skuCode: 'DEMO-A-10', barcode: '8901111111199' }))
    expect(dupSku.status).toBe(409)
    expect(dupSku.body.error.code).toBe('SKU_EXISTS')

    // Sharing a manufacturer barcode is never silent: the second variant is rejected unless explicitly confirmed.
    const dupBarcode = await request(h.app).post('/api/products').set(authHeaders(owner)).send(productBody({ skuCode: 'DEMO-A-10-SHARED', name: 'Demo A 10mg shared barcode', barcode: '8901111111111' }))
    expect(dupBarcode.status).toBe(409)
    expect(dupBarcode.body.error.code).toBe('BARCODE_AMBIGUOUS')
    expect(dupBarcode.body.error.details.existingVariants[0].skuCode).toBe('DEMO-A-10')
    const shared = await request(h.app).post('/api/products').set(authHeaders(owner)).send(productBody({ skuCode: 'DEMO-A-10-SHARED', name: 'Demo A 10mg shared barcode', barcode: '8901111111111', allowSharedBarcode: true }))
    expect(shared.status, JSON.stringify(shared.body)).toBe(200)

    // Searching the shared barcode returns both distinct variants and requires explicit confirmation.
    const scan = await request(h.app).get('/api/products?q=8901111111111').set(authHeaders(owner))
    expect(scan.status).toBe(200)
    expect(scan.body.total).toBe(2)
    expect(scan.body.ambiguousBarcode).toBe(true)
    expect(scan.body.requiresExplicitSelection).toBe(true)
    expect(scan.body.items.map((i: { id: string }) => i.id).sort()).toEqual([a10.product.id, shared.body.product.id].sort())
    expect(scan.body.items.every((i: { matchType: string; sharedBarcode: boolean }) => i.matchType === 'barcode' && i.sharedBarcode)).toBe(true)
    const resolve = await request(h.app).get('/api/catalog/resolve?code=8901111111111').set(authHeaders(owner))
    expect(resolve.body.ambiguous).toBe(true)
    expect(resolve.body.requiresExplicitSelection).toBe(true)
    expect(resolve.body.items).toHaveLength(2)
    expect(resolve.body.message).toMatch(/Confirm the intended/)
  })

  it('keeps historic sale snapshots unchanged when the product display name changes', async () => {
    const h = await freshHarness()
    const owner = await login(h.app, ...DEMO.owner)
    const created = await createProduct(h, owner)
    const snapshot = { skuCode: 'DEMO-A-10', name: 'Demo A 10mg', strength: '10 mg', packLabel: 'Strip of 10 tablets' }
    const { lineId } = insertHistoricSale(h, created.product.id, snapshot)
    const renamed = await request(h.app).patch(`/api/products/${created.product.id}`).set(authHeaders(owner)).send({ name: 'Demo A 10mg Renamed' })
    expect(renamed.status, JSON.stringify(renamed.body)).toBe(200)
    expect(renamed.body.product.name).toBe('Demo A 10mg Renamed')
    expect(renamed.body.product.version).toBe(2)
    const stored = h.db.prepare('SELECT product_snapshot_json FROM sale_lines WHERE id = ?').get(lineId) as { product_snapshot_json: string }
    expect(JSON.parse(stored.product_snapshot_json)).toEqual(snapshot)
    // Archived products remain readable and are excluded from default search.
    const archived = await request(h.app).post(`/api/products/${created.product.id}/archive`).set(authHeaders(owner)).send({ reason: 'Discontinued synthetic variant' })
    expect(archived.status).toBe(200)
    expect(archived.body.product.status).toBe('archived')
    const detail = await request(h.app).get(`/api/products/${created.product.id}`).set(authHeaders(owner))
    expect(detail.status).toBe(200)
    expect(detail.body.product.status).toBe('archived')
    const search = await request(h.app).get('/api/products?q=Renamed').set(authHeaders(owner))
    expect(search.body.total).toBe(0)
    const archivedSearch = await request(h.app).get('/api/products?q=Renamed&status=archived').set(authHeaders(owner))
    expect(archivedSearch.body.total).toBe(1)
    const allSearch = await request(h.app).get('/api/products?q=Renamed&status=all').set(authHeaders(owner))
    expect(allSearch.body.total).toBe(1)
  })

  it('rejects unauthorized catalog writes while allowing read-only roles to search', async () => {
    const h = await freshHarness()
    const cashier = await login(h.app, ...DEMO.cashier)
    const pharmacist = await login(h.app, ...DEMO.pharmacist)
    const stock = await login(h.app, ...DEMO.stock)
    const anonymous = await request(h.app).get('/api/products?q=para')
    expect(anonymous.status).toBe(401)
    expect((await request(h.app).post('/api/products').set(authHeaders(cashier)).send(productBody({ skuCode: 'NOPE-1', barcode: null }))).status).toBe(403)
    expect((await request(h.app).post('/api/products').set(authHeaders(pharmacist)).send(productBody({ skuCode: 'NOPE-2', barcode: null }))).status).toBe(403)
    expect((await request(h.app).post('/api/products').set(authHeaders(stock)).send(productBody({ skuCode: 'NOPE-3', barcode: null }))).status).toBe(403)
    expect((await request(h.app).get('/api/products?q=para').set(authHeaders(cashier))).status).toBe(200)
    expect((await request(h.app).get('/api/catalog/status').set(authHeaders(stock))).status).toBe(200)
    // CSRF is required for mutations even as owner.
    const owner = await login(h.app, ...DEMO.owner)
    const noCsrf = await request(h.app).post('/api/products').set('Cookie', owner.cookie).send(productBody({ skuCode: 'NO-CSRF', barcode: null }))
    expect(noCsrf.status).toBe(403)
  })
})

describe('MD-03 exact pack hierarchy and loose-unit conversion', () => {
  it('derives base + pack + box units and converts strips/loose units to the same base quantity', async () => {
    const h = await freshHarness()
    const owner = await login(h.app, ...DEMO.owner)
    const created = await createProduct(h, owner)
    expect(created.units.map((u) => [u.code, u.factorToBase])).toEqual([
      ['tablet', 1],
      ['pack', 10],
      ['box', 100],
    ])
    const storeId = (h.db.prepare('SELECT id FROM stores').get() as { id: string }).id
    expect(resolveSaleUnit(h.db, storeId, created.product.id, 'tablet', 3).qtyBase).toBe(3)
    expect(resolveSaleUnit(h.db, storeId, created.product.id, 'pack', 12).qtyBase).toBe(120)
    expect(resolveSaleUnit(h.db, storeId, created.product.id, 'box', 1).qtyBase).toBe(100)
    expect(() => resolveSaleUnit(h.db, storeId, created.product.id, 'tablet', 0)).toThrow(/positive whole number/)
    expect(() => resolveSaleUnit(h.db, storeId, created.product.id, 'tablet', 1.5)).toThrow(/positive whole number/)
    expect(() => resolveSaleUnit(h.db, storeId, created.product.id, 'loose', 1)).toThrow(/not configured/)
  })

  it('rejects loose-unit sale for non-splittable products and invalid unit hierarchies', async () => {
    const h = await freshHarness()
    const owner = await login(h.app, ...DEMO.owner)
    const bottle = await createProduct(h, owner, {
      skuCode: 'DEMO-BOTTLE-3',
      name: 'Demo NonSplittable Bottle',
      strength: '5 mg',
      packSizeBase: 3,
      packLabel: 'Bottle of 3 tablets',
      baseUnitLabel: 'tablet',
      boxesPerCase: null,
      barcode: '8901111122222',
      splittable: false,
    })
    expect(bottle.units.map((u) => [u.code, u.factorToBase, u.canSell])).toEqual([
      ['tablet', 1, false],
      ['pack', 3, true],
    ])
    const storeId = (h.db.prepare('SELECT id FROM stores').get() as { id: string }).id
    expect(() => resolveSaleUnit(h.db, storeId, bottle.product.id, 'tablet', 1)).toThrow(/not splittable/)
    expect(resolveSaleUnit(h.db, storeId, bottle.product.id, 'pack', 2).qtyBase).toBe(6)

    // Custom units cannot make a loose unit sellable on a non-splittable product.
    const badNonSplittable = await request(h.app).post('/api/products').set(authHeaders(owner)).send(
      productBody({
        skuCode: 'DEMO-BAD-NONSPLIT',
        barcode: null,
        splittable: false,
        packSizeBase: 10,
        units: [
          { code: 'tablet', label: 'tablet', factorToBase: 1, canSell: true, canPurchase: true },
          { code: 'pack', label: 'Strip of 10', factorToBase: 10, canSell: true, canPurchase: true },
        ],
      }),
    )
    expect(badNonSplittable.status).toBe(400)
    expect(badNonSplittable.body.error.code).toBe('NON_SPLITTABLE_UNIT')

    // Misaligned factors, missing base and splittable-without-loose-sale are rejected.
    const misaligned = await request(h.app).post('/api/products').set(authHeaders(owner)).send(
      productBody({
        skuCode: 'DEMO-BAD-FACTOR',
        barcode: null,
        units: [
          { code: 'tablet', label: 'tablet', factorToBase: 1, canSell: true, canPurchase: true },
          { code: 'pack', label: 'pack', factorToBase: 12, canSell: true, canPurchase: true },
        ],
      }),
    )
    expect(misaligned.status).toBe(400)
    expect(misaligned.body.error.code).toBe('INVALID_UNITS')
  })

  it('freezes SKU, pack size and unit factors once stock/purchase history references the product', async () => {
    const h = await freshHarness()
    const owner = await login(h.app, ...DEMO.owner)
    const seededId = productIdBySku(h, 'DEMO-PARA-500')
    const sku = await request(h.app).patch(`/api/products/${seededId}`).set(authHeaders(owner)).send({ skuCode: 'DEMO-PARA-500-NEW' })
    expect(sku.status).toBe(409)
    expect(sku.body.error.code).toBe('PACK_LOCKED')
    expect(sku.body.error.details.guidance).toMatch(/new product variant/i)
    const pack = await request(h.app).patch(`/api/products/${seededId}`).set(authHeaders(owner)).send({ packSizeBase: 20 })
    expect(pack.status).toBe(409)
    expect(pack.body.error.code).toBe('PACK_LOCKED')
    const unitsPatch = await request(h.app).patch(`/api/products/${seededId}`).set(authHeaders(owner)).send({
      units: [
        { code: 'tablet', label: 'tablet', factorToBase: 1, canSell: true, canPurchase: true },
        { code: 'pack', label: 'Strip of 10', factorToBase: 10, canSell: true, canPurchase: true },
      ],
    })
    expect(unitsPatch.status).toBe(409)
    expect(unitsPatch.body.error.code).toBe('PACK_LOCKED')
    // Non-structural fields can still be corrected on a referenced product.
    const display = await request(h.app).patch(`/api/products/${seededId}`).set(authHeaders(owner)).send({ name: 'Demo Para 500 (display corrected)', defaultRack: 'A-99', barcode: '8900000099999' })
    expect(display.status, JSON.stringify(display.body)).toBe(200)
    expect(display.body.product.name).toBe('Demo Para 500 (display corrected)')
    expect(display.body.product.defaultRack).toBe('A-99')
    expect(display.body.product.barcode).toBe('8900000099999')

    // An unreferenced product can still be corrected, including a pack/SKU change.
    const fresh = await createProduct(h, owner, { skuCode: 'FRESH-UNREFERENCED', barcode: '8901111133333' })
    const changed = await request(h.app).patch(`/api/products/${fresh.product.id}`).set(authHeaders(owner)).send({
      skuCode: 'FRESH-RENAMED-SKU',
      packSizeBase: 20,
      packLabel: 'Strip of 20 tablets',
      units: [
        { code: 'tablet', label: 'tablet', factorToBase: 1, canSell: true, canPurchase: true, isDefaultSale: true },
        { code: 'pack', label: 'Strip of 20 tablets', factorToBase: 20, canSell: true, canPurchase: true, isDefaultPurchase: true },
      ],
    })
    expect(changed.status, JSON.stringify(changed.body)).toBe(200)
    expect(changed.body.product.skuCode).toBe('FRESH-RENAMED-SKU')
    expect(changed.body.product.packSizeBase).toBe(20)
    expect(changed.body.units.map((u: { factorToBase: number }) => u.factorToBase).sort((a: number, b: number) => a - b)).toEqual([1, 20])
    const storeId = (h.db.prepare('SELECT id FROM stores').get() as { id: string }).id
    expect(resolveSaleUnit(h.db, storeId, fresh.product.id, 'pack', 1).qtyBase).toBe(20)
  })
})

describe('MD-02 effective-dated tax/schedule rules and unverified flags', () => {
  it('resolves the rule for the transaction date, allows future-dated changes and rejects overlaps/unauthorized edits', async () => {
    const h = await freshHarness()
    const owner = await login(h.app, ...DEMO.owner)
    const pharmacist = await login(h.app, ...DEMO.pharmacist)
    const cashier = await login(h.app, ...DEMO.cashier)
    const created = await createProduct(h, owner)
    const id = created.product.id
    expect(created.rules[0].gstRateBp).toBe(1200)

    const future = await request(h.app).post(`/api/products/${id}/rules`).set(authHeaders(owner)).send({
      effectiveFrom: '2027-01-01',
      effectiveTo: '2027-12-31',
      hsn: '30049099',
      gstRateBp: 1800,
      schedule: 'h',
      prescriptionRequired: true,
      classificationVerified: true,
      source: 'synthetic future notification',
      storageClass: 'room',
    })
    expect(future.status, JSON.stringify(future.body)).toBe(200)
    expect(future.body.rule.gstRateBp).toBe(1800)

    const before = await request(h.app).get(`/api/products/${id}/rules?asOf=2026-12-22`).set(authHeaders(owner))
    expect(before.body.current.gstRateBp).toBe(1200)
    expect(before.body.current.schedule).toBe('otc')
    expect(before.body.businessDate).toBe('2026-12-22')
    const after = await request(h.app).get(`/api/products/${id}/rules?asOf=2027-01-02`).set(authHeaders(owner))
    expect(after.body.current.gstRateBp).toBe(1800)
    expect(after.body.current.schedule).toBe('h')
    // The stored rules list retains both versions; the current business date is unchanged.
    expect(after.body.items).toHaveLength(2)
    expect(after.body.asOf).toBe('2027-01-02')

    // Overlap rejected.
    const overlap = await request(h.app).post(`/api/products/${id}/rules`).set(authHeaders(owner)).send({
      effectiveFrom: '2027-06-01',
      effectiveTo: '2028-06-01',
      hsn: '30049099',
      gstRateBp: 500,
      schedule: 'otc',
      prescriptionRequired: false,
      classificationVerified: true,
      source: 'synthetic overlap test',
    })
    expect(overlap.status).toBe(409)
    expect(overlap.body.error.code).toBe('RULE_OVERLAP')

    // Pharmacist with catalog.classification.manage can add a non-overlapping future rule.
    const pharmacistRule = await request(h.app).post(`/api/products/${id}/rules`).set(authHeaders(pharmacist)).send({
      effectiveFrom: '2028-01-01',
      hsn: '30049099',
      gstRateBp: 500,
      schedule: 'otc',
      prescriptionRequired: false,
      classificationVerified: true,
      source: 'synthetic pharmacist entry',
    })
    expect(pharmacistRule.status, JSON.stringify(pharmacistRule.body)).toBe(200)
    // Cashier/stock clerk have no classification permission.
    const forbidden = await request(h.app).post(`/api/products/${id}/rules`).set(authHeaders(cashier)).send({
      effectiveFrom: '2029-01-01',
      hsn: '30049099',
      gstRateBp: 500,
      schedule: 'otc',
      classificationVerified: true,
      source: 'should fail',
    })
    expect(forbidden.status).toBe(403)
    expect(forbidden.body.error.code).toBe('FORBIDDEN')

    // Invalid classification edits.
    const badRx = await request(h.app).post(`/api/products/${id}/rules`).set(authHeaders(owner)).send({
      effectiveFrom: '2029-01-01',
      hsn: '30049099',
      gstRateBp: 500,
      schedule: 'h',
      prescriptionRequired: false,
      classificationVerified: true,
      source: 'synthetic',
    })
    expect(badRx.status).toBe(400)
    expect(badRx.body.error.code).toBe('INVALID_PRESCRIPTION_FLAG')
    const unverifiedVerified = await request(h.app).post(`/api/products/${id}/rules`).set(authHeaders(owner)).send({
      effectiveFrom: '2029-01-01',
      hsn: '30049099',
      gstRateBp: 500,
      schedule: 'unverified',
      prescriptionRequired: true,
      classificationVerified: true,
      source: 'synthetic',
    })
    expect(unverifiedVerified.status).toBe(400)
    expect(unverifiedVerified.body.error.code).toBe('INVALID_CLASSIFICATION')
    const missingSource = await request(h.app).post(`/api/products/${id}/rules`).set(authHeaders(owner)).send({
      effectiveFrom: '2029-01-01',
      hsn: '30049099',
      gstRateBp: 500,
      schedule: 'otc',
      classificationVerified: true,
    })
    expect(missingSource.status).toBe(400)
    expect(missingSource.body.error.code).toBe('CLASSIFICATION_SOURCE_REQUIRED')

    // A product whose only rule starts in the future has no current classification.
    const futureOnly = await createProduct(h, owner, {
      skuCode: 'FUTURE-ONLY-1',
      name: 'Future Only Demo',
      barcode: null,
      rule: { effectiveFrom: '2027-06-01', hsn: '30049099', gstRateBp: 1200, schedule: 'otc', classificationVerified: true, source: 'synthetic future' },
    })
    const availability = await request(h.app).get(`/api/products/${futureOnly.product.id}/availability`).set(authHeaders(owner))
    expect(availability.body.rule).toBeNull()
    expect(availability.body.unresolvedClassification).toBe(true)
    expect(availability.body.classificationStatus).toBe('missing')
    expect(availability.body.dispensingBlocked).toBe(true)
  })

  it('flags unverified classifications in search/status and requires source + verification date', async () => {
    const h = await freshHarness()
    const owner = await login(h.app, ...DEMO.owner)
    const created = await createProduct(h, owner, {
      skuCode: 'UNVERIFIED-NEW',
      name: 'Unverified New Demo',
      barcode: '8901111144444',
      rule: { hsn: '30049099', gstRateBp: 1200, schedule: 'unverified', prescriptionRequired: true, classificationVerified: false, source: 'synthetic unclassified' },
    })
    expect(created.rules[0].schedule).toBe('unverified')
    const search = await request(h.app).get('/api/products?q=Unverified%20New').set(authHeaders(owner))
    expect(search.body.total).toBe(1)
    const item = search.body.items[0]
    expect(item.unresolvedClassification).toBe(true)
    expect(item.classificationStatus).toBe('unverified')
    expect(item.rule.classificationVerified).toBe(false)
    expect(search.body.catalog.unresolvedClassificationCount).toBeGreaterThanOrEqual(1)

    const availability = await request(h.app).get(`/api/products/${created.product.id}/availability`).set(authHeaders(owner))
    expect(availability.body.unresolvedClassification).toBe(true)
    expect(availability.body.dispensingBlocked).toBe(true)
    expect(availability.body.dispensingBlockReason).toMatch(/unverified/i)

    // Seeded unverified product is flagged in catalog status with a reason.
    const status = await request(h.app).get('/api/catalog/status').set(authHeaders(owner))
    expect(status.status).toBe(200)
    expect(status.body.offline).toBe(true)
    expect(status.body.productCount).toBe(11)
    expect(status.body.activeProductCount).toBe(11)
    expect(status.body.unresolvedClassificationCount).toBe(2)
    const unresolvedSkus = status.body.unresolvedClassification.map((u: { skuCode: string }) => u.skuCode)
    expect(unresolvedSkus).toContain('DEMO-UNVERIFIED')
    expect(unresolvedSkus).toContain('UNVERIFIED-NEW')
    expect(status.body.indexes).toContain('idx_products_barcode')
    expect(status.body.indexes).toContain('idx_product_aliases_lookup')
    expect(status.body.lastProductUpdatedAt).toBeTruthy()
    expect(status.body.lastRuleVerifiedAt).toBeTruthy()
    expect(status.body.catalogVersion).toMatch(/\d+:/)
  })
})

describe('MD-04 indexed search, variant distinctions, aliases and catalog freshness', () => {
  it('ranks exact barcode/SKU first, returns variant facts, supports rack/status filters and pagination', async () => {
    const h = await freshHarness()
    const owner = await login(h.app, ...DEMO.owner)
    const para = await request(h.app).get('/api/products?q=para').set(authHeaders(owner))
    expect(para.status).toBe(200)
    expect(para.body.total).toBe(2)
    const p500 = para.body.items.find((i: { skuCode: string }) => i.skuCode === 'DEMO-PARA-500')
    const p650 = para.body.items.find((i: { skuCode: string }) => i.skuCode === 'DEMO-PARA-650')
    expect(p500).toMatchObject({
      strength: '500 mg',
      dosageForm: 'Tablet',
      packLabel: 'Strip of 10 tablets',
      totalSaleable: 220,
      nearestExpiry: '2027-02-28',
      mrpPaise: 3000,
      classificationStatus: 'verified',
      unresolvedClassification: false,
    })
    expect(p500.racks).toEqual(['A-01', 'A-02'])
    expect(p500.rule.gstRateBp).toBe(1200)
    expect(p650.nearestExpiry).toBe('2027-05-31')
    expect(p650.totalSaleable).toBe(80)
    expect(para.body.requiresExplicitSelection).toBe(true)

    // Exact barcode and exact SKU outrank name/contains matches.
    const barcode = await request(h.app).get('/api/products?q=8900000000011').set(authHeaders(owner))
    expect(barcode.body.items[0].skuCode).toBe('DEMO-PARA-500')
    expect(barcode.body.items[0].matchType).toBe('barcode')
    expect(barcode.body.requiresExplicitSelection).toBe(false)
    const sku = await request(h.app).get('/api/products?q=DEMO-PARA-500').set(authHeaders(owner))
    expect(sku.body.items[0].skuCode).toBe('DEMO-PARA-500')
    expect(sku.body.items[0].matchType).toBe('sku')
    expect(sku.body.items[0].matchRank).toBeLessThan(sku.body.items[1]?.matchRank ?? 99)

    // Typo fallback (bounded Levenshtein).
    const typo = await request(h.app).get('/api/products?q=parra').set(authHeaders(owner))
    expect(typo.status).toBe(200)
    expect(typo.body.fuzzyFallback).toBe(true)
    expect(typo.body.total).toBeGreaterThanOrEqual(2)
    expect(typo.body.items.map((i: { skuCode: string }) => i.skuCode)).toEqual(expect.arrayContaining(['DEMO-PARA-500', 'DEMO-PARA-650']))
    expect(typo.body.items[0].matchType).toBe('fuzzy')
    expect(typo.body.didYouMean.length).toBeGreaterThan(0)
    const none = await request(h.app).get('/api/products?q=zzzzzzzz').set(authHeaders(owner))
    expect(none.body.total).toBe(0)
    expect(none.body.items).toEqual([])

    // Rack filter covers product default rack and per-lot override.
    const rackA02 = await request(h.app).get('/api/products?rack=A-02').set(authHeaders(owner))
    expect(rackA02.body.items.map((i: { skuCode: string }) => i.skuCode)).toEqual(['DEMO-PARA-500'])
    const rackB01 = await request(h.app).get('/api/products?rack=B-01').set(authHeaders(owner))
    expect(rackB01.body.items.map((i: { skuCode: string }) => i.skuCode)).toEqual(['DEMO-AZITH-250'])
    const rackSearch = await request(h.app).get('/api/products?rack=A-01&q=para').set(authHeaders(owner))
    expect(rackSearch.body.total).toBe(1)

    // Pagination is bounded and stable.
    const page1 = await request(h.app).get('/api/products?limit=2&offset=0').set(authHeaders(owner))
    const page2 = await request(h.app).get('/api/products?limit=2&offset=2').set(authHeaders(owner))
    expect(page1.body.items).toHaveLength(2)
    expect(page2.body.items).toHaveLength(2)
    expect(page1.body.total).toBe(10)
    expect(page1.body.items[0].id).not.toBe(page2.body.items[0].id)
    const capped = await request(h.app).get('/api/products?limit=999').set(authHeaders(owner))
    expect(capped.body.limit).toBe(200)
  })

  it('adds/searches aliases and reflects edits immediately in local indexes', async () => {
    const h = await freshHarness()
    const owner = await login(h.app, ...DEMO.owner)
    const cashier = await login(h.app, ...DEMO.cashier)
    const para650 = productIdBySku(h, 'DEMO-PARA-650')
    const add = await request(h.app).post(`/api/products/${para650}/aliases`).set(authHeaders(owner)).send({ alias: 'FeverFix Demo', kind: 'name' })
    expect(add.status, JSON.stringify(add.body)).toBe(200)
    expect(add.body.alias.alias).toBe('FeverFix Demo')
    const exact = await request(h.app).get('/api/products?q=FeverFix%20Demo').set(authHeaders(owner))
    expect(exact.body.items[0].skuCode).toBe('DEMO-PARA-650')
    expect(exact.body.items[0].matchType).toBe('alias')
    expect(exact.body.items[0].aliases.map((a: { alias: string }) => a.alias)).toContain('FeverFix Demo')
    const dup = await request(h.app).post(`/api/products/${para650}/aliases`).set(authHeaders(owner)).send({ alias: 'feverfix demo', kind: 'name' })
    expect(dup.status).toBe(409)
    expect(dup.body.error.code).toBe('ALIAS_EXISTS')
    expect((await request(h.app).post(`/api/products/${para650}/aliases`).set(authHeaders(cashier)).send({ alias: 'Nope' })).status).toBe(403)
    const aliases = await request(h.app).get(`/api/products/${para650}/aliases`).set(authHeaders(owner))
    expect(aliases.body.items).toHaveLength(1)
    const del = await request(h.app).delete(`/api/products/${para650}/aliases/${add.body.alias.id}`).set(authHeaders(owner))
    expect(del.status).toBe(200)
    const afterDelete = await request(h.app).get('/api/products?q=FeverFix%20Demo').set(authHeaders(owner))
    expect(afterDelete.body.total).toBe(0)
  })

  it('updates catalog version metadata after approved changes and flags unresolved classifications', async () => {
    const h = await freshHarness()
    const owner = await login(h.app, ...DEMO.owner)
    const before = await request(h.app).get('/api/catalog/status').set(authHeaders(owner))
    expect(before.body.productCount).toBe(10)
    expect(before.body.unresolvedClassificationCount).toBe(1)
    expect(before.body.unresolvedClassification[0].skuCode).toBe('DEMO-UNVERIFIED')
    const created = await createProduct(h, owner, { skuCode: 'VERSION-NEW', name: 'Version New Demo', barcode: null })
    const afterCreate = await request(h.app).get('/api/catalog/status').set(authHeaders(owner))
    expect(afterCreate.body.productCount).toBe(11)
    expect(afterCreate.body.catalogVersion).not.toBe(before.body.catalogVersion)
    expect(afterCreate.body.lastProductUpdatedAt >= before.body.lastProductUpdatedAt).toBe(true)
    await request(h.app).patch(`/api/products/${created.product.id}`).set(authHeaders(owner)).send({ name: 'Version New Demo v2' })
    const afterUpdate = await request(h.app).get('/api/catalog/status').set(authHeaders(owner))
    expect(afterUpdate.body.catalogVersion).not.toBe(afterCreate.body.catalogVersion)
  })
})

describe('MD-02/INV-04 stock policy and rack defaults', () => {
  it('reads/updates stock policy, validates supplier and non-negative values, and restricts edits', async () => {
    const h = await freshHarness()
    const owner = await login(h.app, ...DEMO.owner)
    const cashier = await login(h.app, ...DEMO.cashier)
    const para500 = productIdBySku(h, 'DEMO-PARA-500')
    const supplierId = (h.db.prepare("SELECT id FROM suppliers WHERE code = 'SUP-01'").get() as { id: string }).id
    const supplier2 = (h.db.prepare("SELECT id FROM suppliers WHERE code = 'SUP-02'").get() as { id: string }).id
    const current = await request(h.app).get(`/api/products/${para500}/stock-policy`).set(authHeaders(owner))
    expect(current.status).toBe(200)
    expect(current.body.stockPolicy).toMatchObject({ minStockBase: 20, targetStockBase: 40, safetyStockBase: 10, defaultSupplierId: supplierId })

    const updated = await request(h.app).patch(`/api/products/${para500}/stock-policy`).set(authHeaders(owner)).send({ minStockBase: 25, targetStockBase: 120, safetyStockBase: 12, defaultSupplierId: supplier2 })
    expect(updated.status, JSON.stringify(updated.body)).toBe(200)
    expect(updated.body.stockPolicy).toMatchObject({ minStockBase: 25, targetStockBase: 120, safetyStockBase: 12, defaultSupplierId: supplier2 })
    const reread = await request(h.app).get(`/api/products/${para500}/stock-policy`).set(authHeaders(owner))
    expect(reread.body.stockPolicy.targetStockBase).toBe(120)

    const badTarget = await request(h.app).patch(`/api/products/${para500}/stock-policy`).set(authHeaders(owner)).send({ minStockBase: 100, targetStockBase: 50 })
    expect(badTarget.status).toBe(400)
    const negative = await request(h.app).patch(`/api/products/${para500}/stock-policy`).set(authHeaders(owner)).send({ safetyStockBase: -1 })
    expect(negative.status).toBe(400)
    const unknownSupplier = await request(h.app).patch(`/api/products/${para500}/stock-policy`).set(authHeaders(owner)).send({ defaultSupplierId: 'does-not-exist' })
    expect(unknownSupplier.status).toBe(400)
    expect(unknownSupplier.body.error.code).toBe('UNKNOWN_SUPPLIER')
    expect((await request(h.app).patch(`/api/products/${para500}/stock-policy`).set(authHeaders(cashier)).send({ minStockBase: 1 })).status).toBe(403)

    // Archived suppliers cannot be selected as a policy default either.
    await request(h.app).post(`/api/suppliers/${supplier2}/archive`).set(authHeaders(owner)).send({ reason: 'synthetic archive' })
    const archivedDefault = await request(h.app).patch(`/api/products/${para500}/stock-policy`).set(authHeaders(owner)).send({ defaultSupplierId: supplier2 })
    expect(archivedDefault.status).toBe(409)
    expect(archivedDefault.body.error.code).toBe('SUPPLIER_ARCHIVED')
  })

  it('exposes availability with FEFO lots and does not auto-allocate unconfirmed variants', async () => {
    const h = await freshHarness()
    const owner = await login(h.app, ...DEMO.owner)
    const para500 = productIdBySku(h, 'DEMO-PARA-500')
    const availability = await request(h.app).get(`/api/products/${para500}/availability`).set(authHeaders(owner))
    expect(availability.status).toBe(200)
    expect(availability.body.totalEligibleBase).toBe(220)
    expect(availability.body.lots.map((l: { batchNo: string }) => l.batchNo)).toEqual(['DP500-A', 'DP500-B'])
    expect(availability.body.lots[0]).toMatchObject({ rack: 'A-01', mrpPaise: 3000, saleableBase: 120 })
    expect(availability.body.lots[1]).toMatchObject({ rack: 'A-02', mrpPaise: 3200, saleableBase: 100 })
    expect(availability.body.unresolvedClassification).toBe(false)
    // FEFO plan takes the earlier expiry lot first; caller still needs explicit confirmation.
    const storeId = (h.db.prepare('SELECT id FROM stores').get() as { id: string }).id
    const plan = planSaleAllocations(h.db, { storeId, productId: para500, qtyBase: 130, businessDate: '2026-12-22' })
    expect(plan.map((p) => [p.lot.batch_no, p.qtyBase])).toEqual([
      ['DP500-A', 120],
      ['DP500-B', 10],
    ])
  })
})
