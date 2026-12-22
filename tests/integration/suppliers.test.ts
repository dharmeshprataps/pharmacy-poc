import { afterEach, describe, expect, it } from 'vitest'
import request from 'supertest'
import { DEMO, authHeaders, login, makeHarness, type TestHarness } from '../helpers/app'
import { newId } from '../../src/server/db'
import {
  assertSupplierSelectable,
  getActiveSupplierForPurchase,
  getSupplierTerms,
  paymentDueDate,
  supplierReturnDeadline,
} from '../../src/server/services/suppliers'

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})

async function freshHarness(): Promise<TestHarness> {
  const h = makeHarness()
  cleanups.push(h.close)
  return h
}

function supplierBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    code: 'SUP-NEW-1',
    name: 'Synthetic New Distributors',
    gstin: '27AAACX1234E1Z5',
    drugLicenceNo: 'MH-SYN-2026-100',
    drugLicenceExpiry: '2028-12-31',
    contactPerson: 'Demo Contact',
    phone: '9000000200',
    email: 'orders@example.invalid',
    address: '1 Synthetic Estate',
    city: 'Pune',
    state: 'Maharashtra',
    stateCode: '27',
    paymentTermsDays: 30,
    creditLimitPaise: 5_000_000,
    leadTimeDays: 3,
    returnWindowDays: 45,
    returnTermsVerified: true,
    notes: 'synthetic supplier for tests',
    ...overrides,
  }
}

function storeId(h: TestHarness): string {
  return (h.db.prepare('SELECT id FROM stores').get() as { id: string }).id
}

function productIdBySku(h: TestHarness, sku: string): string {
  return (h.db.prepare('SELECT id FROM products WHERE sku_code = ?').get(sku) as { id: string }).id
}

describe('PUR-01 supplier master, terms and archive lifecycle', () => {
  it('creates suppliers with validated terms, exposes proposed due/return dates and differentiates two suppliers', async () => {
    const h = await freshHarness()
    const owner = await login(h.app, ...DEMO.owner)
    const created = await request(h.app).post('/api/suppliers').set(authHeaders(owner)).send(supplierBody())
    expect(created.status, JSON.stringify(created.body)).toBe(200)
    const s = created.body.supplier
    expect(s).toMatchObject({
      code: 'SUP-NEW-1',
      name: 'Synthetic New Distributors',
      gstin: '27AAACX1234E1Z5',
      drugLicenceNo: 'MH-SYN-2026-100',
      paymentTermsDays: 30,
      creditLimitPaise: 5_000_000,
      leadTimeDays: 3,
      returnWindowDays: 45,
      returnTermsVerified: true,
      active: true,
    })
    expect(s.terms).toMatchObject({ paymentTermsDays: 30, leadTimeDays: 3, returnWindowDays: 45, returnTermsVerified: true })
    expect(paymentDueDate(s.terms, '2026-12-22')).toBe('2027-01-21')
    expect(supplierReturnDeadline(s.terms, '2027-02-28')).toBe('2027-01-14')

    // Second supplier with different terms yields different due/return dates.
    const second = await request(h.app).post('/api/suppliers').set(authHeaders(owner)).send(
      supplierBody({
        code: 'SUP-NEW-2',
        name: 'Another Synthetic Agency',
        gstin: '27AAACY5678F1Z2',
        paymentTermsDays: 15,
        leadTimeDays: 5,
        returnWindowDays: 60,
        creditLimitPaise: 9_000_000,
      }),
    )
    expect(second.status, JSON.stringify(second.body)).toBe(200)
    expect(paymentDueDate(second.body.supplier.terms, '2026-12-22')).toBe('2027-01-06')
    expect(supplierReturnDeadline(second.body.supplier.terms, '2027-02-28')).toBe('2026-12-30')

    // List/filter/search and detailed terms.
    const list = await request(h.app).get('/api/suppliers?q=synthetic').set(authHeaders(owner))
    expect(list.status).toBe(200)
    expect(list.body.total).toBe(2)
    expect(list.body.items.map((i: { code: string }) => i.code)).toEqual(expect.arrayContaining(['SUP-NEW-1', 'SUP-NEW-2']))
    const byGstin = await request(h.app).get('/api/suppliers?q=27AAACY5678F1Z2').set(authHeaders(owner))
    expect(byGstin.body.items.map((i: { code: string }) => i.code)).toEqual(['SUP-NEW-2'])
    const detail = await request(h.app).get(`/api/suppliers/${s.id}`).set(authHeaders(owner))
    expect(detail.status).toBe(200)
    expect(detail.body.supplier.terms.returnWindowDays).toBe(45)
    expect(detail.body.products).toEqual([])

    // Seeded unverified-terms supplier exposes null return deadline rather than assuming a window.
    const seeded = await request(h.app).get('/api/suppliers?q=Unverified').set(authHeaders(owner))
    expect(seeded.body.total).toBe(1)
    expect(seeded.body.items[0].returnTermsVerified).toBe(false)
    expect(supplierReturnDeadline(seeded.body.items[0].terms, '2027-02-28')).toBeNull()
  })

  it('validates duplicates, GSTIN/licence and terms; rejects unauthorized or CSRF-less changes', async () => {
    const h = await freshHarness()
    const owner = await login(h.app, ...DEMO.owner)
    const cashier = await login(h.app, ...DEMO.cashier)
    const pharmacist = await login(h.app, ...DEMO.pharmacist)
    const stock = await login(h.app, ...DEMO.stock)
    expect((await request(h.app).post('/api/suppliers').set(authHeaders(owner)).send(supplierBody())).status).toBe(200)

    const dup = await request(h.app).post('/api/suppliers').set(authHeaders(owner)).send(supplierBody({ code: 'sup-new-1', gstin: '27AAACX1234E1Z6' }))
    expect(dup.status).toBe(409)
    expect(dup.body.error.code).toBe('SUPPLIER_CODE_EXISTS')

    const badGstin = await request(h.app).post('/api/suppliers').set(authHeaders(owner)).send(supplierBody({ code: 'SUP-BAD-1', gstin: 'NOT-A-GSTIN' }))
    expect(badGstin.status).toBe(400)
    expect(badGstin.body.error.code).toBe('INVALID_GSTIN')
    const mismatch = await request(h.app).post('/api/suppliers').set(authHeaders(owner)).send(supplierBody({ code: 'SUP-BAD-2', gstin: '27AAACX1234E1Z5', stateCode: '29' }))
    expect(mismatch.status).toBe(400)
    expect(mismatch.body.error.code).toBe('GSTIN_STATE_MISMATCH')
    const badTerms = await request(h.app).post('/api/suppliers').set(authHeaders(owner)).send(supplierBody({ code: 'SUP-BAD-3', paymentTermsDays: -1 }))
    expect(badTerms.status).toBe(400)
    const badWindow = await request(h.app).post('/api/suppliers').set(authHeaders(owner)).send(supplierBody({ code: 'SUP-BAD-4', returnTermsVerified: true, returnWindowDays: 0 }))
    expect(badWindow.status).toBe(400)
    expect(badWindow.body.error.code).toBe('INVALID_TERMS')
    const badEmail = await request(h.app).post('/api/suppliers').set(authHeaders(owner)).send(supplierBody({ code: 'SUP-BAD-5', email: 'not-an-email' }))
    expect(badEmail.status).toBe(400)
    expect(badEmail.body.error.code).toBe('INVALID_EMAIL')
    const badLicence = await request(h.app).post('/api/suppliers').set(authHeaders(owner)).send(supplierBody({ code: 'SUP-BAD-6', drugLicenceExpiry: '2026-13-40' }))
    expect(badLicence.status).toBe(400)
    expect(badLicence.body.error.code).toBe('INVALID_LICENCE_EXPIRY')

    // Only supplier.manage (owner) may change terms; read roles differ.
    expect((await request(h.app).post('/api/suppliers').set(authHeaders(cashier)).send(supplierBody({ code: 'SUP-NO-1' }))).status).toBe(403)
    expect((await request(h.app).post('/api/suppliers').set(authHeaders(pharmacist)).send(supplierBody({ code: 'SUP-NO-2' }))).status).toBe(403)
    expect((await request(h.app).post('/api/suppliers').set(authHeaders(stock)).send(supplierBody({ code: 'SUP-NO-3' }))).status).toBe(403)
    expect((await request(h.app).get('/api/suppliers').set(authHeaders(stock))).status).toBe(200)
    expect((await request(h.app).get('/api/suppliers').set(authHeaders(cashier))).status).toBe(403)
    expect((await request(h.app).get('/api/suppliers')).status).toBe(401)
    const noCsrf = await request(h.app).post('/api/suppliers').set('Cookie', owner.cookie).send(supplierBody({ code: 'SUP-NO-CSRF' }))
    expect(noCsrf.status).toBe(403)

    // PATCH validation and audit.
    const seeded = (h.db.prepare("SELECT id FROM suppliers WHERE code = 'SUP-01'").get() as { id: string }).id
    const patched = await request(h.app).patch(`/api/suppliers/${seeded}`).set(authHeaders(owner)).send({ paymentTermsDays: 45, leadTimeDays: 7, contactPerson: 'Updated Contact' })
    expect(patched.status, JSON.stringify(patched.body)).toBe(200)
    expect(patched.body.supplier).toMatchObject({ paymentTermsDays: 45, leadTimeDays: 7, contactPerson: 'Updated Contact' })
    expect((await request(h.app).patch(`/api/suppliers/${seeded}`).set(authHeaders(owner)).send({ returnWindowDays: -5 })).status).toBe(400)
    expect((await request(h.app).patch(`/api/suppliers/${seeded}`).set(authHeaders(owner)).send({ gstin: 'bad' })).status).toBe(400)
    expect((await request(h.app).patch(`/api/suppliers/${seeded}`).set(authHeaders(cashier)).send({ paymentTermsDays: 5 })).status).toBe(403)
    const audit = h.db.prepare("SELECT COUNT(*) AS c FROM audit_events WHERE action IN ('supplier.created','supplier.updated')").get() as { c: number }
    expect(audit.c).toBeGreaterThanOrEqual(2)
  })

  it('archives without deleting history: stay on old purchases, blocked for new purchase until reactivated', async () => {
    const h = await freshHarness()
    const owner = await login(h.app, ...DEMO.owner)
    const stock = await login(h.app, ...DEMO.stock)
    const created = await request(h.app).post('/api/suppliers').set(authHeaders(owner)).send(supplierBody())
    const supplier = created.body.supplier
    // Historic posted purchase referencing the supplier.
    const purchaseId = newId()
    h.db
      .prepare(
        `INSERT INTO purchases(id, store_id, supplier_id, invoice_no, invoice_date, status, source, created_by, created_at, updated_at)
         VALUES (?, ?, ?, 'OLD-INV-001', '2026-12-01', 'posted', 'manual', ?, ?, ?)`,
      )
      .run(purchaseId, storeId(h), supplier.id, (h.db.prepare("SELECT id FROM users WHERE username='owner'").get() as { id: string }).id, h.now().toISOString(), h.now().toISOString())

    const archived = await request(h.app).post(`/api/suppliers/${supplier.id}/archive`).set(authHeaders(owner)).send({ reason: 'Synthetic archive test' })
    expect(archived.status, JSON.stringify(archived.body)).toBe(200)
    expect(archived.body.supplier.active).toBe(false)
    // Idempotent archive.
    const archivedAgain = await request(h.app).post(`/api/suppliers/${supplier.id}/archive`).set(authHeaders(owner)).send({})
    expect(archivedAgain.status).toBe(200)
    expect(archivedAgain.body.supplier.active).toBe(false)

    // Old purchase still resolves the archived supplier for history/rendering.
    const oldDoc = h.db
      .prepare('SELECT p.invoice_no, p.status, s.code, s.name, s.active FROM purchases p JOIN suppliers s ON s.id = p.supplier_id WHERE p.id = ?')
      .get(purchaseId) as { invoice_no: string; status: string; code: string; name: string; active: number }
    expect(oldDoc).toMatchObject({ invoice_no: 'OLD-INV-001', status: 'posted', code: 'SUP-NEW-1', name: 'Synthetic New Distributors', active: 0 })
    const detail = await request(h.app).get(`/api/suppliers/${supplier.id}`).set(authHeaders(owner))
    expect(detail.status).toBe(200)
    expect(detail.body.supplier.active).toBe(false)

    // New purchase selection is blocked at the helper boundary.
    expect(() => assertSupplierSelectable(h.db, storeId(h), supplier.id)).toThrow(/archived/)
    expect(() => getActiveSupplierForPurchase(h.db, storeId(h), supplier.id)).toThrow(/archived/)
    try {
      assertSupplierSelectable(h.db, storeId(h), supplier.id)
      throw new Error('expected assertSupplierSelectable to throw')
    } catch (error) {
      expect((error as { code?: string }).code).toBe('SUPPLIER_ARCHIVED')
    }
    // Terms history is still readable.
    expect(getSupplierTerms(h.db, storeId(h), supplier.id).returnWindowDays).toBe(45)

    // Search visibility: active filter excludes, inactive filter includes.
    const activeList = await request(h.app).get('/api/suppliers?active=true&q=Synthetic%20New').set(authHeaders(owner))
    expect(activeList.body.total).toBe(0)
    const inactiveList = await request(h.app).get('/api/suppliers?active=false&q=Synthetic%20New').set(authHeaders(owner))
    expect(inactiveList.body.total).toBe(1)
    const allList = await request(h.app).get('/api/suppliers?q=Synthetic%20New').set(authHeaders(owner))
    expect(allList.body.total).toBe(1)

    // Reactivation restores selectability.
    const reactivated = await request(h.app).patch(`/api/suppliers/${supplier.id}`).set(authHeaders(owner)).send({ active: true })
    expect(reactivated.status, JSON.stringify(reactivated.body)).toBe(200)
    expect(reactivated.body.supplier.active).toBe(true)
    expect(assertSupplierSelectable(h.db, storeId(h), supplier.id).id).toBe(supplier.id)
    // Archive again then use the dedicated reactivate endpoint; stock clerk cannot archive.
    await request(h.app).post(`/api/suppliers/${supplier.id}/archive`).set(authHeaders(owner)).send({})
    expect((await request(h.app).post(`/api/suppliers/${supplier.id}/reactivate`).set(authHeaders(stock))).status).toBe(403)
    const reactivated2 = await request(h.app).post(`/api/suppliers/${supplier.id}/reactivate`).set(authHeaders(owner))
    expect(reactivated2.status).toBe(200)
    expect(reactivated2.body.supplier.active).toBe(true)
    expect((await request(h.app).post(`/api/suppliers/${supplier.id}/archive`).set(authHeaders(stock)).send({})).status).toBe(403)
    const actions = (h.db.prepare("SELECT action FROM audit_events WHERE entity_id = ? ORDER BY rowid").all(supplier.id) as Array<{ action: string }>).map((a) => a.action)
    expect(actions).toContain('supplier.archived')
    expect(actions).toContain('supplier.reactivated')
  })
})

describe('PUR-01 supplier product mappings', () => {
  it('maps supplier item codes to product + purchase unit, validates duplicates and keeps mappings editable', async () => {
    const h = await freshHarness()
    const owner = await login(h.app, ...DEMO.owner)
    const cashier = await login(h.app, ...DEMO.cashier)
    const supplierId = (h.db.prepare("SELECT id FROM suppliers WHERE code = 'SUP-01'").get() as { id: string }).id
    const para500 = productIdBySku(h, 'DEMO-PARA-500')

    const created = await request(h.app).post(`/api/suppliers/${supplierId}/products`).set(authHeaders(owner)).send({
      supplierCode: 'DIST-PARA-500-PACK',
      supplierName: 'Demo Para 500 (distributor description)',
      productId: para500,
      unitCode: 'pack',
      packDescription: 'Strip of 10 tablets',
    })
    expect(created.status, JSON.stringify(created.body)).toBe(200)
    expect(created.body.mapping).toMatchObject({ supplierId, supplierCode: 'DIST-PARA-500-PACK', productId: para500, unitCode: 'pack' })
    expect(created.body.mapping.product).toMatchObject({ id: para500, skuCode: 'DEMO-PARA-500' })

    const list = await request(h.app).get(`/api/suppliers/${supplierId}/products`).set(authHeaders(owner))
    expect(list.status).toBe(200)
    expect(list.body.items).toHaveLength(1)
    expect(list.body.supplier.code).toBe('SUP-01')

    // Duplicate supplier item code and duplicate product/unit mapping are rejected.
    const dupCode = await request(h.app).post(`/api/suppliers/${supplierId}/products`).set(authHeaders(owner)).send({ supplierCode: 'DIST-PARA-500-PACK', productId: para500, unitCode: 'tablet' })
    expect(dupCode.status).toBe(409)
    expect(dupCode.body.error.code).toBe('SUPPLIER_CODE_CONFLICT')
    const dupMapping = await request(h.app).post(`/api/suppliers/${supplierId}/products`).set(authHeaders(owner)).send({ supplierCode: 'DIST-PARA-500-PACK-2', productId: para500, unitCode: 'pack' })
    expect(dupMapping.status).toBe(409)
    expect(dupMapping.body.error.code).toBe('SUPPLIER_PRODUCT_EXISTS')

    // Unknown product/unit validation.
    const badProduct = await request(h.app).post(`/api/suppliers/${supplierId}/products`).set(authHeaders(owner)).send({ supplierCode: 'X-1', productId: 'missing-product', unitCode: 'pack' })
    expect(badProduct.status).toBe(400)
    expect(badProduct.body.error.code).toBe('UNKNOWN_PRODUCT')
    const badUnit = await request(h.app).post(`/api/suppliers/${supplierId}/products`).set(authHeaders(owner)).send({ supplierCode: 'X-2', productId: para500, unitCode: 'box' })
    expect(badUnit.status).toBe(400)
    expect(badUnit.body.error.code).toBe('UNKNOWN_UNIT')
    expect((await request(h.app).post(`/api/suppliers/${supplierId}/products`).set(authHeaders(cashier)).send({ supplierCode: 'X-3', productId: para500, unitCode: 'pack' })).status).toBe(403)

    // Edit mapping code/unit, re-check uniqueness.
    const mappingId = created.body.mapping.id
    const patched = await request(h.app).patch(`/api/suppliers/${supplierId}/products/${mappingId}`).set(authHeaders(owner)).send({ supplierCode: 'DIST-PARA-500-STRIP', unitCode: 'tablet', packDescription: 'Loose tablet' })
    expect(patched.status, JSON.stringify(patched.body)).toBe(200)
    expect(patched.body.mapping).toMatchObject({ supplierCode: 'DIST-PARA-500-STRIP', unitCode: 'tablet', packDescription: 'Loose tablet' })
    const second = await request(h.app).post(`/api/suppliers/${supplierId}/products`).set(authHeaders(owner)).send({ supplierCode: 'DIST-PARA-500-OTHER', productId: para500, unitCode: 'pack' })
    expect(second.status).toBe(200)
    const clash = await request(h.app).patch(`/api/suppliers/${supplierId}/products/${mappingId}`).set(authHeaders(owner)).send({ supplierCode: 'DIST-PARA-500-OTHER' })
    expect(clash.status).toBe(409)
    expect(clash.body.error.code).toBe('SUPPLIER_CODE_CONFLICT')

    // Deleting frees the code again; archived suppliers cannot receive new mappings.
    const deleted = await request(h.app).delete(`/api/suppliers/${supplierId}/products/${mappingId}`).set(authHeaders(owner))
    expect(deleted.status).toBe(200)
    expect((await request(h.app).get(`/api/suppliers/${supplierId}/products`).set(authHeaders(owner))).body.items).toHaveLength(1)
    await request(h.app).post(`/api/suppliers/${supplierId}/archive`).set(authHeaders(owner)).send({})
    const archivedMapping = await request(h.app).post(`/api/suppliers/${supplierId}/products`).set(authHeaders(owner)).send({ supplierCode: 'DIST-PARA-500-STRIP', productId: para500, unitCode: 'pack' })
    expect(archivedMapping.status).toBe(409)
    expect(archivedMapping.body.error.code).toBe('SUPPLIER_ARCHIVED')
  })
})
