import { afterEach, describe, expect, it } from 'vitest'
import request from 'supertest'
import { DEMO, authHeaders, login, makeHarness, type TestHarness } from '../helpers/app'
import { newId } from '../../src/server/db'

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})

function setup(): TestHarness {
  const h = makeHarness()
  cleanups.push(h.close)
  return h
}

type Session = Awaited<ReturnType<typeof login>>
type RoleKey = 'owner' | 'pharmacist' | 'cashier' | 'stock' | 'accountant'

async function loginRoles(h: TestHarness, roles: RoleKey[]): Promise<Record<RoleKey, Session>> {
  const out = {} as Record<RoleKey, Session>
  for (const role of roles) {
    const creds = DEMO[role] as readonly [string, string]
    out[role] = await login(h.app, creds[0], creds[1])
  }
  return out
}

function count(h: TestHarness, table: string, where = '1=1', ...params: unknown[]): number {
  return Number((h.db.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE ${where}`).get(...(params as never[])) as { c: number }).c)
}

function ownerId(h: TestHarness): string {
  return (h.db.prepare("SELECT id FROM users WHERE username = 'owner'").get() as { id: string }).id
}

interface MdProductSpec {
  sku: string
  name: string
  brand?: string
  ingredient?: string
  strength?: string
  dosageForm?: string
  route?: string
  releaseType?: string
  schedule?: 'otc' | 'h' | 'h1' | 'x' | 'ndps' | 'unverified'
  rxRequired?: boolean
  verified?: boolean
  baseUnitLabel?: string
  packSizeBase?: number
  packLabel?: string
  stock?: { qty: number; mrpPaise?: number; costMicros?: number; expiry?: string; batch?: string } | null
}

interface MdProduct {
  id: string
  sku: string
  name: string
  lotId: string | null
}

/** Synthetic MD-06 product created through the real catalogue API (+ one opening lot inserted as a synthetic fixture). */
async function createMdProduct(h: TestHarness, owner: Session, spec: MdProductSpec): Promise<MdProduct> {
  const ingredient = spec.ingredient ?? 'Synthetic paracetamol'
  const strength = spec.strength ?? '500 mg'
  const response = await request(h.app).post('/api/products').set(authHeaders(owner)).send({
    skuCode: spec.sku,
    name: spec.name,
    brand: spec.brand ?? 'MD06 Synthetic Labs',
    genericName: ingredient,
    composition: [{ ingredient, strength }],
    strength,
    dosageForm: spec.dosageForm ?? 'Tablet',
    route: spec.route ?? 'Oral',
    releaseType: spec.releaseType ?? 'Immediate',
    packSizeBase: spec.packSizeBase ?? 10,
    packLabel: spec.packLabel ?? 'Strip of 10 tablets',
    baseUnitLabel: spec.baseUnitLabel ?? 'tablet',
    category: 'MD-06 synthetic',
    defaultRack: 'M-06',
    splittable: true,
    rule: {
      hsn: '30049099',
      gstRateBp: 1200,
      taxInclusive: true,
      schedule: spec.schedule ?? 'h',
      prescriptionRequired: spec.rxRequired ?? true,
      classificationVerified: spec.verified ?? true,
      source: 'synthetic MD-06 fixture',
      storageClass: 'room',
      effectiveFrom: '2026-04-01',
    },
    provenance: { source: 'synthetic MD-06 integration fixture' },
    notes: 'Synthetic MD-06 composition reference fixture; no real medicine data',
  })
  expect(response.status, JSON.stringify(response.body)).toBe(200)
  const id = response.body.product.id as string
  let lotId: string | null = null
  if (spec.stock) {
    const product = h.db.prepare('SELECT store_id, sku_code, pack_size_base FROM products WHERE id = ?').get(id) as { store_id: string; sku_code: string; pack_size_base: number }
    lotId = newId()
    const batch = spec.stock.batch ?? `${spec.sku}-A`
    const expiry = spec.stock.expiry ?? '2027-09-30'
    const mrpPaise = spec.stock.mrpPaise ?? 8000
    const costMicros = spec.stock.costMicros ?? 500_000_000
    const ts = '2026-12-22T00:00:00.000Z'
    h.db
      .prepare(
        `INSERT INTO lots(id, store_id, product_id, supplier_id, batch_no, expiry_date, expiry_precision, mrp_paise, pack_size_base, rack, landed_cost_micros, received_base_qty, is_opening, created_by, created_at)
         VALUES (?, ?, ?, NULL, ?, ?, 'day', ?, ?, 'M-06', ?, ?, 1, ?, ?)`,
      )
      .run(lotId, product.store_id, id, batch, expiry, mrpPaise, product.pack_size_base, costMicros, spec.stock.qty, ownerId(h), ts)
    h.db
      .prepare(
        `INSERT INTO stock_movements(id, store_id, lot_id, product_id, movement_group_id, type, state, qty_delta, source_type, source_id, reason, actor_user_id, business_date, created_at)
         VALUES (?, ?, ?, ?, ?, 'opening', 'saleable', ?, 'opening', ?, 'Synthetic MD-06 opening stock', ?, '2026-12-22', ?)`,
      )
      .run(newId(), product.store_id, lotId, id, newId(), spec.stock.qty, `md06-${spec.sku}`, ownerId(h), ts)
  }
  return { id, sku: spec.sku, name: spec.name, lotId }
}

const SOURCE = { sku: 'MD06-PARA-500', name: 'MD06 Para 500', brand: 'MD06 Source Labs', ingredient: 'Synthetic paracetamol', strength: '500 mg' } as const
const EXACT = { sku: 'MD06-PARA-500-ALT', name: 'MD06 Para 500 Alt', brand: 'MD06 Alt Labs', ingredient: 'Synthetic paracetamol', strength: '500 mg' } as const

async function createRxAndVerify(
  h: TestHarness,
  sessions: Record<RoleKey, Session>,
  productId: string,
  options: { qtyBase?: number; reference?: string; patientName?: string; prescriberName?: string } = {},
): Promise<{ rxId: string; lineId: string; reference: string }> {
  const reference = options.reference ?? `RX-MD06-${Math.random().toString(36).slice(2, 8).toUpperCase()}`
  const captured = await request(h.app)
    .post('/api/prescriptions')
    .set(authHeaders(sessions.cashier))
    .send({
      patient: { name: options.patientName ?? 'MD06 Synthetic Patient', age: 42, gender: 'F', phone: '9000000933', address: '9 Synthetic Street' },
      prescriber: { name: options.prescriberName ?? 'Dr MD06 Synthetic', regNo: 'REG-MD06-1', address: '10 Synthetic Clinic Road' },
      rxDate: '2026-12-20',
      reference,
      notes: 'Synthetic MD-06 substitution test fixture',
      lines: [{ productId, authorizedQtyBase: options.qtyBase ?? 10, prescribedText: 'Synthetic prescribed item' }],
    })
  expect(captured.status, JSON.stringify(captured.body)).toBe(200)
  const rxId = captured.body.id as string
  const lineId = captured.body.lines[0].id as string
  const verified = await request(h.app).post(`/api/prescriptions/${rxId}/verify`).set(authHeaders(sessions.pharmacist)).send({})
  expect(verified.status, JSON.stringify(verified.body)).toBe(200)
  expect(verified.body.status).toBe('verified')
  return { rxId, lineId, reference }
}

function saleBody(productId: string, prescriptionId: string, key: string, qtyUnits = 1): Record<string, unknown> {
  return {
    idempotencyKey: key,
    prescriptionId,
    items: [{ productId, unitCode: 'tablet', qtyUnits }],
    tenders: [{ mode: 'cash', amountPaise: 50000 }],
  }
}

function postSale(h: TestHarness, cashier: Session, body: Record<string, unknown>) {
  return request(h.app).post('/api/sales').set(authHeaders(cashier)).send(body)
}

/** Quote first so the cash tender exactly matches the invoice total (no change/rounding noise in gate tests). */
async function postSaleExact(h: TestHarness, cashier: Session, productId: string, prescriptionId: string, key: string, qtyUnits = 1) {
  const quote = await request(h.app).post('/api/sales/quote').set(authHeaders(cashier)).send({
    prescriptionId,
    items: [{ productId, unitCode: 'tablet', qtyUnits }],
  })
  expect(quote.status, JSON.stringify(quote.body)).toBe(200)
  const totalPaise = quote.body.totals.totalPaise as number
  return postSale(h, cashier, {
    idempotencyKey: key,
    prescriptionId,
    items: [{ productId, unitCode: 'tablet', qtyUnits }],
    tenders: [{ mode: 'cash', amountPaise: totalPaise }],
  })
}

function requestSub(h: TestHarness, session: Session, body: Record<string, unknown>) {
  return request(h.app).post('/api/composition-reference/substitutions').set(authHeaders(session)).send(body)
}

function approveSub(h: TestHarness, session: Session, id: string, overrides: Record<string, unknown> = {}) {
  return request(h.app)
    .post(`/api/composition-reference/substitutions/${id}/prescriber-approval`)
    .set(authHeaders(session))
    .send({ method: 'phone', reference: 'CALL-MD06-001', approvedAt: '2026-12-22T08:30:00.000Z', notes: 'Synthetic prescriber approval call', ...overrides })
}

function verifySub(h: TestHarness, session: Session, id: string, body: Record<string, unknown> = {}) {
  return request(h.app).post(`/api/composition-reference/substitutions/${id}/verify`).set(authHeaders(session)).send(body)
}

function rejectSub(h: TestHarness, session: Session, id: string, reason = 'Synthetic rejection reason') {
  return request(h.app).post(`/api/composition-reference/substitutions/${id}/reject`).set(authHeaders(session)).send({ reason })
}

/** Create a requested -> prescriber-approved -> pharmacist-verified substitution for a replaced Rx line. */
async function verifiedSubstitution(
  h: TestHarness,
  sessions: Record<RoleKey, Session>,
  rx: { rxId: string; lineId: string },
  replacementProductId: string,
): Promise<{ id: string; request: any }> {
  const requested = await requestSub(h, sessions.pharmacist, {
    prescriptionId: rx.rxId,
    prescriptionLineId: rx.lineId,
    replacementProductId,
    reason: 'Synthetic brand unavailable; same composition alternative proposed',
  })
  expect(requested.status, JSON.stringify(requested.body)).toBe(200)
  const id = requested.body.id as string
  const approved = await approveSub(h, sessions.pharmacist, id)
  expect(approved.status, JSON.stringify(approved.body)).toBe(200)
  const verified = await verifySub(h, sessions.pharmacist, id)
  expect(verified.status, JSON.stringify(verified.body)).toBe(200)
  expect(verified.body.status).toBe('verified')
  return { id, request: requested.body }
}

describe('MD-06 composition reference lookup', () => {
  it('returns only exact ingredient/strength/route/form/release matches with reasons and availability/price; different strength or release is a near miss with mismatch reasons; lookup never swaps or mutates', async () => {
    const h = setup()
    const s = await loginRoles(h, ['owner', 'pharmacist', 'cashier', 'stock', 'accountant'])
    const source = await createMdProduct(h, s.owner, { ...SOURCE, stock: { qty: 100, mrpPaise: 8000 } })
    const exact = await createMdProduct(h, s.owner, { ...EXACT, stock: { qty: 50, mrpPaise: 8500 } })
    const stronger = await createMdProduct(h, s.owner, { sku: 'MD06-PARA-650', name: 'MD06 Para 650', strength: '650 mg', stock: { qty: 40, mrpPaise: 9000 } })
    const extended = await createMdProduct(h, s.owner, { sku: 'MD06-PARA-500-XR', name: 'MD06 Para 500 XR', releaseType: 'Extended Release', stock: { qty: 30, mrpPaise: 11000 } })
    const capsule = await createMdProduct(h, s.owner, { sku: 'MD06-PARA-500-CAP', name: 'MD06 Para 500 Capsule', dosageForm: 'Capsule', stock: { qty: 20, mrpPaise: 8200 } })
    const rectal = await createMdProduct(h, s.owner, { sku: 'MD06-PARA-500-RECT', name: 'MD06 Para 500 Rectal', route: 'Rectal', stock: { qty: 15, mrpPaise: 8300 } })
    const otherIngredient = await createMdProduct(h, s.owner, { sku: 'MD06-IBU-500', name: 'MD06 Ibu 500', ingredient: 'Synthetic ibuprofen', stock: { qty: 25, mrpPaise: 7000 } })
    const otcAlt = await createMdProduct(h, s.owner, { sku: 'MD06-PARA-500-OTC', name: 'MD06 Para 500 OTC', brand: 'MD06 OTC Labs', schedule: 'otc', rxRequired: false, stock: { qty: 20, mrpPaise: 7500 } })
    const unverifiedAlt = await createMdProduct(h, s.owner, { sku: 'MD06-PARA-500-UNV', name: 'MD06 Para 500 Unverified', brand: 'MD06 Unverified Labs', verified: false, stock: { qty: 10, mrpPaise: 7600 } })
    const archivedAlt = await createMdProduct(h, s.owner, { sku: 'MD06-PARA-500-ARCH', name: 'MD06 Para 500 Archived', brand: 'MD06 Archived Labs', stock: { qty: 10, mrpPaise: 7700 } })
    const archived = await request(h.app).post(`/api/products/${archivedAlt.id}/archive`).set(authHeaders(s.owner)).send({ reason: 'Synthetic archived reference for MD-06' })
    expect(archived.status, JSON.stringify(archived.body)).toBe(200)

    const before = { products: count(h, 'products'), saleLines: count(h, 'sale_lines'), movements: count(h, 'stock_movements'), prescriptions: count(h, 'prescriptions'), substitutions: count(h, 'rx_substitutions') }
    const sourceBefore = (await request(h.app).get(`/api/products/${source.id}`).set(authHeaders(s.owner))).body

    // RBAC: pharmacist-only reference search (owner also holds rx.verify); counter/stock/accountant are refused.
    expect((await request(h.app).get(`/api/composition-reference/search?productId=${source.id}`)).status).toBe(401)
    // Owner baseline excludes clinical authority (rx.verify belongs to the pharmacist role only).
    for (const role of ['owner', 'cashier', 'stock', 'accountant'] as const) {
      const denied = await request(h.app).get(`/api/composition-reference/search?productId=${source.id}`).set(authHeaders(s[role]))
      expect(denied.status, role).toBe(403)
    }
    const allowed = await request(h.app).get(`/api/composition-reference/search?productId=${source.id}`).set(authHeaders(s.pharmacist))
    expect(allowed.status).toBe(200)
    const searched = await request(h.app).get(`/api/composition-reference/search?productId=${source.id}`).set(authHeaders(s.pharmacist))
    expect(searched.status).toBe(200)
    const body = searched.body
    expect(body.mode).toBe('product')
    expect(body.businessDate).toBe('2026-12-22')
    expect(body.source.product).toMatchObject({ id: source.id, name: SOURCE.name, strength: '500 mg', dosageForm: 'Tablet', route: 'Oral', releaseType: 'Immediate', schedule: 'h', prescriptionRequired: true, classificationVerified: true })
    expect(body.source.availability).toMatchObject({ saleableQtyBase: 100, lotCount: 1, mrpFromPaise: 8000, mrpToPaise: 8000, mrpPerBaseFromPaise: 800, nearestExpiry: '2027-09-30' })

    // Exact matches: active exact alt, OTC alt (exact composition but not permitted), unverified alt, archived alt.
    const exactIds = body.exactMatches.map((m: any) => m.product.id).sort()
    expect(exactIds).toEqual([exact.id, otcAlt.id, unverifiedAlt.id, archivedAlt.id].sort())
    expect(body.exactMatches.every((m: any) => m.match.exact && m.match.mismatches.length === 0 && m.match.matchReasons.length === 6)).toBe(true)
    // Different strength/release/form/route are NOT exact; they appear only as near matches with the reason.
    for (const near of [stronger, extended, capsule, rectal]) {
      expect(exactIds, near.sku).not.toContain(near.id)
      expect(body.nearMatches.map((m: any) => m.product.id), near.sku).toContain(near.id)
    }
    expect(body.exactMatches.map((m: any) => m.product.id)).not.toContain(stronger.id)
    expect(body.exactMatches.map((m: any) => m.product.id)).not.toContain(extended.id)
    // Different active ingredient is neither exact nor near.
    expect(body.exactMatches.map((m: any) => m.product.id)).not.toContain(otherIngredient.id)
    expect(body.nearMatches.map((m: any) => m.product.id)).not.toContain(otherIngredient.id)

    const exactMatch = body.exactMatches.find((m: any) => m.product.id === exact.id)
    expect(exactMatch).toMatchObject({
      match: { exact: true },
      substitution: { eligible: true, blockers: [] },
      availability: { saleableQtyBase: 50, lotCount: 1, mrpFromPaise: 8500, mrpToPaise: 8500, mrpPerBaseFromPaise: 850, nearestExpiry: '2027-09-30' },
      product: { name: EXACT.name, brand: 'MD06 Alt Labs', skuCode: EXACT.sku, schedule: 'h', prescriptionRequired: true, classificationVerified: true },
    })
    expect(exactMatch.product.composition).toEqual([{ ingredient: 'Synthetic paracetamol', strength: '500 mg' }])
    expect(exactMatch.match.matchReasons.join(' ')).toMatch(/Active ingredients and per-ingredient strengths match exactly/)
    expect(exactMatch.match.matchReasons.join(' ')).toMatch(/Release characteristics match \(Immediate\)/)
    expect(exactMatch.match.matchReasons.join(' ')).toMatch(/Base unit matches \(tablet\)/)
    // Availability/price compare against the source (source 100 @ ₹80.00 vs exact alt 50 @ ₹85.00).
    expect(exactMatch.availability.mrpFromPaise).not.toBe(body.source.availability.mrpFromPaise)
    expect(exactMatch.availability.saleableQtyBase).not.toBe(body.source.availability.saleableQtyBase)

    // Near misses carry explicit mismatch reasons and are never substitution-eligible.
    const strongerNear = body.nearMatches.find((m: any) => m.product.id === stronger.id)
    expect(strongerNear.match.exact).toBe(false)
    expect(strongerNear.match.mismatches.map((m: any) => m.code)).toEqual(expect.arrayContaining(['STRENGTH_MISMATCH', 'INGREDIENTS_OR_STRENGTH_MISMATCH']))
    expect(strongerNear.match.mismatches.find((m: any) => m.code === 'STRENGTH_MISMATCH')).toMatchObject({ field: 'strength', source: '500 mg', candidate: '650 mg' })
    expect(strongerNear.substitution.eligible).toBe(false)
    expect(strongerNear.substitution.blockers.map((b: any) => b.code)).toContain('NOT_EXACT_MATCH')
    const extendedNear = body.nearMatches.find((m: any) => m.product.id === extended.id)
    expect(extendedNear.match.mismatches.map((m: any) => m.code)).toEqual(['RELEASE_TYPE_MISMATCH'])
    expect(extendedNear.match.mismatches[0]).toMatchObject({ field: 'releaseType', source: 'Immediate', candidate: 'Extended Release' })
    expect(body.nearMatches.find((m: any) => m.product.id === capsule.id).match.mismatches.map((m: any) => m.code)).toEqual(['DOSAGE_FORM_MISMATCH'])
    expect(body.nearMatches.find((m: any) => m.product.id === rectal.id).match.mismatches.map((m: any) => m.code)).toEqual(['ROUTE_MISMATCH'])
    expect(body.nearMatches.every((m: any) => m.match.exact === false && m.substitution.eligible === false)).toBe(true)

    // Exact-but-not-permitted references are shown as exact with blockers (never silently offered for substitution).
    const otcMatch = body.exactMatches.find((m: any) => m.product.id === otcAlt.id)
    expect(otcMatch.substitution.eligible).toBe(false)
    expect(otcMatch.substitution.blockers.map((b: any) => b.code)).toEqual(expect.arrayContaining(['SCHEDULE_MISMATCH', 'PRESCRIPTION_REQUIREMENT_MISMATCH']))
    expect(body.exactMatches.find((m: any) => m.product.id === unverifiedAlt.id).substitution.blockers.map((b: any) => b.code)).toContain('CLASSIFICATION_UNVERIFIED')
    expect(body.exactMatches.find((m: any) => m.product.id === archivedAlt.id).substitution.blockers.map((b: any) => b.code)).toContain('ARCHIVED')
    expect(body.counts).toEqual({ exact: 4, near: 4, substitutable: 1 })

    // Search mode groups by composition and returns matches for a pharmacist text query (deduplicated by composition key).
    const q = await request(h.app).get('/api/composition-reference/search?q=MD06%20Para%20500').set(authHeaders(s.pharmacist))
    expect(q.status).toBe(200)
    expect(q.body.mode).toBe('search')
    expect(q.body.groups.length).toBeGreaterThanOrEqual(1)
    const group = q.body.groups.find((g: any) => g.source.product.id === source.id)
    expect(group, JSON.stringify(q.body.groups.map((g: any) => g.source.product.name))).toBeTruthy()
    expect(group.exactMatches.map((m: any) => m.product.id)).toContain(exact.id)
    expect(group.nearMatches.map((m: any) => m.product.id)).toContain(stronger.id)
    expect(q.body.counts.exact).toBeGreaterThanOrEqual(3)
    expect((await request(h.app).get('/api/composition-reference/search?q=a').set(authHeaders(s.pharmacist))).status).toBe(400)
    expect((await request(h.app).get('/api/composition-reference/search').set(authHeaders(s.pharmacist))).status).toBe(400)
    expect((await request(h.app).get('/api/composition-reference/search?productId=no-such-product').set(authHeaders(s.pharmacist))).status).toBe(404)
    // includeNear=0 suppresses near matches but keeps exact matches.
    const noNear = await request(h.app).get(`/api/composition-reference/search?productId=${source.id}&includeNear=0`).set(authHeaders(s.pharmacist))
    expect(noNear.body.nearMatches).toEqual([])
    expect(noNear.body.exactMatches.map((m: any) => m.product.id).sort()).toEqual(exactIds)
    // Cost/margin fields are not exposed in the reference response.
    expect(JSON.stringify(searched.body)).not.toContain('landedCostMicros')
    expect(JSON.stringify(searched.body)).not.toContain('costMicros')

    // Read-only: lookup never swaps the prescription product, mutates products or posts stock/invoice/substitution state.
    expect({ products: count(h, 'products'), saleLines: count(h, 'sale_lines'), movements: count(h, 'stock_movements'), prescriptions: count(h, 'prescriptions'), substitutions: count(h, 'rx_substitutions') }).toEqual(before)
    const sourceAfter = (await request(h.app).get(`/api/products/${source.id}`).set(authHeaders(s.owner))).body
    expect(sourceAfter.product).toEqual(sourceBefore.product)
    expect(sourceAfter.currentRule).toEqual(sourceBefore.currentRule)
  })
})

describe('MD-06 Rx substitution requires documented prescriber approval + pharmacist verification', () => {
  it('blocks dispensing a same-composition replacement without an approved substitution, then dispenses once approved+verified and retains the original + chosen references on prescription and invoice', async () => {
    const h = setup()
    const s = await loginRoles(h, ['owner', 'pharmacist', 'cashier', 'stock'])
    const source = await createMdProduct(h, s.owner, { ...SOURCE, stock: { qty: 100, mrpPaise: 8000 } })
    const exact = await createMdProduct(h, s.owner, { ...EXACT, stock: { qty: 50, mrpPaise: 8500 } })
    const stronger = await createMdProduct(h, s.owner, { sku: 'MD06-PARA-650', name: 'MD06 Para 650', strength: '650 mg' })
    // Reviewer-2 repro: exact composition but a different base unit (strip vs tablet) must never be substitution-eligible.
    const unitAlt = await createMdProduct(h, s.owner, { sku: 'MD06-PARA-500-STRIP', name: 'MD06 Para 500 Strip Unit', brand: 'MD06 Strip Labs', baseUnitLabel: 'strip', packSizeBase: 1, packLabel: 'Single strip', stock: { qty: 10, mrpPaise: 8500 } })
    const rx = await createRxAndVerify(h, s, source.id)
    const before = { products: count(h, 'products'), saleLines: count(h, 'sale_lines'), sales: count(h, 'sales'), movements: count(h, 'stock_movements') }

    // Attempt Rx replacement without prescriber approval → blocked before any stock/sale/fulfilment change.
    const blockedNoRequest = await postSale(h, s.cashier, saleBody(exact.id, rx.rxId, 'md06-blocked-no-request'))
    expect(blockedNoRequest.status, JSON.stringify(blockedNoRequest.body)).toBe(409)
    expect(blockedNoRequest.body.error.code).toBe('RX_SUBSTITUTION_NOT_APPROVED')
    expect(blockedNoRequest.body.error.details).toMatchObject({
      reason: 'NO_SUBSTITUTION_REQUEST',
      prescriptionId: rx.rxId,
      originalProductId: source.id,
      replacementProductId: exact.id,
      prescriptionLineId: rx.lineId,
      substitutionId: null,
      requiredSteps: expect.arrayContaining(['request_substitution', 'prescriber_approval', 'pharmacist_verification']),
    })
    expect({ products: count(h, 'products'), saleLines: count(h, 'sale_lines'), sales: count(h, 'sales'), movements: count(h, 'stock_movements') }).toEqual(before)
    const lineAfterBlocked = h.db.prepare('SELECT fulfilled_qty_base FROM prescription_lines WHERE id = ?').get(rx.lineId) as { fulfilled_qty_base: number }
    expect(lineAfterBlocked.fulfilled_qty_base).toBe(0)

    // Substitution request is pharmacist-only; the replacement must be an exact composition match (not stronger / different release).
    for (const role of ['cashier', 'stock'] as const) {
      expect((await requestSub(h, s[role], { prescriptionId: rx.rxId, prescriptionLineId: rx.lineId, replacementProductId: exact.id })).status, role).toBe(403)
    }
    const notEquivalent = await requestSub(h, s.pharmacist, { prescriptionId: rx.rxId, prescriptionLineId: rx.lineId, replacementProductId: stronger.id, reason: 'Try stronger dose' })
    expect(notEquivalent.status, JSON.stringify(notEquivalent.body)).toBe(409)
    expect(notEquivalent.body.error.code).toBe('COMPOSITION_NOT_EQUIVALENT')
    expect(notEquivalent.body.error.details.mismatches.map((m: { code: string }) => m.code)).toContain('STRENGTH_MISMATCH')
    const sameProduct = await requestSub(h, s.pharmacist, { prescriptionId: rx.rxId, prescriptionLineId: rx.lineId, replacementProductId: source.id })
    expect(sameProduct.status).toBe(400)
    expect(sameProduct.body.error.code).toBe('SAME_PRODUCT')
    // Reviewer-2 repro: base-unit mismatch — exact composition match is reference-only and cannot be requested.
    const unitRef = await request(h.app).get(`/api/composition-reference/search?productId=${source.id}`).set(authHeaders(s.pharmacist))
    expect(unitRef.status).toBe(200)
    // Base unit is part of the exact signature/match key: a strip-base exact-composition product is a NEAR miss, never exact.
    expect(unitRef.body.exactMatches.map((m: any) => m.product.id)).not.toContain(unitAlt.id)
    const unitMatch = unitRef.body.nearMatches.find((m: any) => m.product.id === unitAlt.id)
    expect(unitMatch, JSON.stringify(unitRef.body.nearMatches.map((m: any) => m.product.id))).toBeTruthy()
    expect(unitMatch.match.exact).toBe(false)
    expect(unitMatch.product.baseUnitLabel).toBe('strip')
    expect(unitMatch.match.mismatches.map((m: any) => m.code)).toContain('BASE_UNIT_MISMATCH')
    expect(unitMatch.match.mismatches.find((m: any) => m.code === 'BASE_UNIT_MISMATCH')).toMatchObject({ field: 'baseUnit', label: 'Base unit', source: 'tablet', candidate: 'strip' })
    expect(unitMatch.match.matchReasons.join(' ')).not.toMatch(/Base unit matches/)
    expect(unitMatch.substitution.eligible).toBe(false)
    expect(unitMatch.substitution.blockers.map((b: any) => b.code)).toEqual(expect.arrayContaining(['BASE_UNIT_MISMATCH', 'NOT_EXACT_MATCH']))
    const unitRequest = await requestSub(h, s.pharmacist, { prescriptionId: rx.rxId, prescriptionLineId: rx.lineId, replacementProductId: unitAlt.id, reason: 'Try different base unit' })
    expect(unitRequest.status, JSON.stringify(unitRequest.body)).toBe(409)
    expect(unitRequest.body.error.code).toBe('COMPOSITION_NOT_EQUIVALENT')
    expect(unitRequest.body.error.details.mismatches.map((m: any) => m.code)).toContain('BASE_UNIT_MISMATCH')
    expect(unitRequest.body.error.details.mismatches.find((m: any) => m.code === 'BASE_UNIT_MISMATCH')).toMatchObject({ source: 'tablet', candidate: 'strip' })
    // The diff comes from the base unit changing (unitAlt is otherwise an exact 500 mg Tablet/Oral/Immediate composition match); no row is created.
    expect(count(h, 'rx_substitutions')).toBe(0)

    // Request: stores the original request (source product snapshot, rationale, requester/time) and chosen replacement.
    const requested = await requestSub(h, s.pharmacist, {
      prescriptionId: rx.rxId,
      prescriptionLineId: rx.lineId,
      replacementProductId: exact.id,
      reason: 'Synthetic source brand out of stock; same strength/form/release alternative proposed',
    })
    expect(requested.status, JSON.stringify(requested.body)).toBe(200)
    const subId = requested.body.id as string
    const sub = requested.body
    expect(sub).toMatchObject({
      id: subId,
      status: 'requested',
      prescriptionLineId: rx.lineId,
      originalProductId: source.id,
      replacementProductId: exact.id,
      reason: 'Synthetic source brand out of stock; same strength/form/release alternative proposed',
      requestedByName: expect.any(String),
      nextStep: 'record_prescriber_approval',
    })
    expect(sub.originalProduct).toMatchObject({ id: source.id, name: SOURCE.name, strength: '500 mg', dosageForm: 'Tablet', route: 'Oral', releaseType: 'Immediate', schedule: 'h' })
    expect(sub.replacementProduct).toMatchObject({ id: exact.id, name: EXACT.name, strength: '500 mg', dosageForm: 'Tablet', route: 'Oral', releaseType: 'Immediate', schedule: 'h' })
    expect(sub.prescription).toMatchObject({ id: rx.rxId, prescriberName: 'Dr MD06 Synthetic', prescriberRegNo: 'REG-MD06-1' })
    expect(sub.matchKey).toMatch(/^[0-9a-f]{64}$/)
    expect(sub.matchBasis.reasons).toHaveLength(6)
    expect(sub.prescriberApproval).toBeNull()
    expect(sub.verification).toBeNull()
    // Duplicate active request is refused with the existing id (no duplicate row).
    const duplicate = await requestSub(h, s.pharmacist, { prescriptionId: rx.rxId, prescriptionLineId: rx.lineId, replacementProductId: exact.id })
    expect(duplicate.status).toBe(409)
    expect(duplicate.body.error.code).toBe('SUBSTITUTION_EXISTS')
    expect(duplicate.body.error.details.substitutionId).toBe(subId)
    expect(count(h, 'rx_substitutions')).toBe(1)
    // The list endpoint is pharmacist-only and returns the requested evidence; invalid filters are rejected.
    const listed = await request(h.app).get(`/api/composition-reference/substitutions?prescriptionId=${rx.rxId}`).set(authHeaders(s.pharmacist))
    expect(listed.status).toBe(200)
    expect(listed.body).toMatchObject({ total: 1, limit: 50, offset: 0 })
    expect(listed.body.items[0]).toMatchObject({ id: subId, status: 'requested', originalProductId: source.id, replacementProductId: exact.id })
    expect((await request(h.app).get(`/api/composition-reference/substitutions?prescriptionId=${rx.rxId}`).set(authHeaders(s.cashier))).status).toBe(403)
    expect((await request(h.app).get(`/api/composition-reference/substitutions/${subId}`).set(authHeaders(s.cashier))).status).toBe(403)
    expect((await request(h.app).get(`/api/composition-reference/substitutions/${subId}`).set(authHeaders(s.pharmacist))).status).toBe(200)
    expect((await request(h.app).get('/api/composition-reference/substitutions?status=bogus').set(authHeaders(s.pharmacist))).status).toBe(400)

    // Requested but no prescriber approval yet → still blocked, with the specific missing step.
    const blockedRequested = await postSale(h, s.cashier, saleBody(exact.id, rx.rxId, 'md06-blocked-requested'))
    expect(blockedRequested.status).toBe(409)
    expect(blockedRequested.body.error.code).toBe('RX_SUBSTITUTION_NOT_APPROVED')
    expect(blockedRequested.body.error.details).toMatchObject({ reason: 'PRESCRIBER_APPROVAL_MISSING', substitutionId: subId, substitutionStatus: 'requested' })
    expect(count(h, 'sales')).toBe(0)

    // Pharmacist cannot verify before documented prescriber approval.
    const verifyTooEarly = await verifySub(h, s.pharmacist, subId)
    expect(verifyTooEarly.status).toBe(409)
    expect(verifyTooEarly.body.error.code).toBe('RX_SUBSTITUTION_STATE')
    expect(verifyTooEarly.body.error.details.required).toBe('prescriber_approval')

    // Prescriber approval validation: method/reference/approvedAt must be real, not future and not before the Rx date.
    expect((await approveSub(h, s.pharmacist, subId, { method: 'telepathy' })).status).toBe(400)
    expect((await approveSub(h, s.pharmacist, subId, { reference: '   ' })).status).toBe(400)
    expect((await approveSub(h, s.pharmacist, subId, { approvedAt: 'not-a-date' })).status).toBe(400)
    expect((await approveSub(h, s.pharmacist, subId, { approvedAt: '2026-12-22T09:30:00.000Z' })).body.error.code).toBe('APPROVAL_IN_FUTURE')
    expect((await approveSub(h, s.pharmacist, subId, { approvedAt: '2026-12-19T08:00:00.000Z' })).body.error.code).toBe('APPROVAL_BEFORE_RX')
    // Cashier/stock cannot record prescriber approval or verify.
    expect((await approveSub(h, s.cashier, subId)).status).toBe(403)
    expect((await approveSub(h, s.stock, subId)).status).toBe(403)

    const approved = await approveSub(h, s.pharmacist, subId, {
      method: 'phone',
      reference: 'CALL-MD06-001',
      approvedAt: '2026-12-22T08:30:00.000Z',
      notes: 'Prescriber confirmed same-composition alternative and quantity by phone (synthetic).',
    })
    expect(approved.status, JSON.stringify(approved.body)).toBe(200)
    expect(approved.body.status).toBe('prescriber_approved')
    expect(approved.body.prescriberApproval).toMatchObject({
      method: 'phone', reference: 'CALL-MD06-001', approvedAt: '2026-12-22T08:30:00.000Z', notes: 'Prescriber confirmed same-composition alternative and quantity by phone (synthetic).', recordedByName: expect.any(String), recordedAt: '2026-12-22T09:00:00.000Z',
    })
    expect(approved.body.nextStep).toBe('pharmacist_verify')
    // Still no sale: prescriber-approved is not enough without separate pharmacist verification.
    const blockedApproved = await postSale(h, s.cashier, saleBody(exact.id, rx.rxId, 'md06-blocked-approved'))
    expect(blockedApproved.status).toBe(409)
    expect(blockedApproved.body.error.code).toBe('RX_SUBSTITUTION_NOT_APPROVED')
    expect(blockedApproved.body.error.details).toMatchObject({ reason: 'PHARMACIST_VERIFICATION_MISSING', substitutionId: subId, substitutionStatus: 'prescriber_approved' })
    expect(count(h, 'sales')).toBe(0)
    // Re-recording identical approval evidence is idempotent; changing it is refused.
    const replayApproval = await approveSub(h, s.pharmacist, subId, { method: 'phone', reference: 'CALL-MD06-001', approvedAt: '2026-12-22T08:30:00.000Z', notes: 'Prescriber confirmed same-composition alternative and quantity by phone (synthetic).' })
    expect(replayApproval.status).toBe(200)
    expect(count(h, 'audit_events', "action = 'rx_substitution.prescriber_approved'")).toBe(1)
    expect((await approveSub(h, s.pharmacist, subId, { reference: 'CALL-OTHER' })).status).toBe(409)

    // Separate pharmacist verification (rx.verify) — cashier/stock refused.
    expect((await verifySub(h, s.cashier, subId)).status).toBe(403)
    expect((await verifySub(h, s.stock, subId)).status).toBe(403)
    const verified = await verifySub(h, s.pharmacist, subId, { note: 'Composition reference and replacement product matched; verified against prescription (synthetic).' })
    expect(verified.status, JSON.stringify(verified.body)).toBe(200)
    expect(verified.body.status).toBe('verified')
    expect(verified.body.verification).toMatchObject({ verifiedByName: expect.any(String), verifiedAt: '2026-12-22T09:00:00.000Z', note: 'Composition reference and replacement product matched; verified against prescription (synthetic).' })
    expect(verified.body.nextStep).toBe('dispense')
    expect(count(h, 'audit_events', "action = 'rx_substitution.verified'")).toBe(1)
    // Replaying verification is idempotent (no extra audit rows).
    expect((await verifySub(h, s.pharmacist, subId)).status).toBe(200)
    expect(count(h, 'audit_events', "action = 'rx_substitution.verified'")).toBe(1)

    // Dispense the chosen replacement against the original prescription line: 1 tablet (1 base unit) consumed from the 10 authorized.
    const sold = await postSaleExact(h, s.cashier, exact.id, rx.rxId, 'md06-approved-sale-1')
    expect(sold.status, JSON.stringify(sold.body)).toBe(200)
    const saleId = sold.body.sale.id as string
    const invoiceNo = sold.body.sale.invoice_no as string
    const soldLine = sold.body.lines[0]
    expect(soldLine).toMatchObject({ product_id: exact.id, qty_base: 1, prescription_line_id: rx.lineId, substitution_id: subId, substituted_for_product_id: source.id })
    expect(soldLine.substitution).toMatchObject({
      id: subId,
      prescriptionId: rx.rxId,
      prescriptionLineId: rx.lineId,
      originalProductId: source.id,
      originalProductName: SOURCE.name,
      originalProductStrength: '500 mg',
      replacementProductId: exact.id,
      replacementProductName: EXACT.name,
      prescriberApproval: { method: 'phone', reference: 'CALL-MD06-001', approvedAt: '2026-12-22T08:30:00.000Z' },
      verifiedAt: '2026-12-22T09:00:00.000Z',
      verifiedByName: expect.any(String),
    })
    expect(sold.body.sale.prescriptionReference).toBe(rx.reference)
    // Invoice-safe substitution evidence excludes patient/prescriber PII.
    expect(JSON.stringify(soldLine.substitution)).not.toContain('Dr MD06 Synthetic')
    expect(JSON.stringify(soldLine.substitution)).not.toContain('MD06 Synthetic Patient')
    // Prescription and stock reflect the substitution: original line fulfilled by chosen product, alt lot consumed, source lot untouched.
    const rxAfter = await request(h.app).get(`/api/prescriptions/${rx.rxId}`).set(authHeaders(s.pharmacist))
    expect(rxAfter.status).toBe(200)
    expect(rxAfter.body.status).toBe('partially_fulfilled')
    expect(rxAfter.body.substitutions).toHaveLength(1)
    expect(rxAfter.body.substitutions[0]).toMatchObject({ id: subId, status: 'verified', originalProductId: source.id, replacementProductId: exact.id, prescriptionLineId: rx.lineId })
    expect(rxAfter.body.substitutions[0].prescriberApproval).toMatchObject({ method: 'phone', reference: 'CALL-MD06-001', approvedAt: '2026-12-22T08:30:00.000Z' })
    expect(rxAfter.body.substitutions[0].verification).toMatchObject({ verifiedAt: '2026-12-22T09:00:00.000Z' })
    expect(rxAfter.body.substitutions[0].dispenses).toHaveLength(1)
    expect(rxAfter.body.substitutions[0].dispenses[0]).toMatchObject({ saleId, invoiceNo, qtyBase: 1 })
    expect(rxAfter.body.lines[0]).toMatchObject({ product_id: source.id, fulfilled_qty_base: 1, remaining_qty_base: 9 })
    expect(rxAfter.body.lines[0].substitutions.map((x: any) => x.id)).toEqual([subId])
    expect((h.db.prepare('SELECT fulfilled_qty_base FROM prescription_lines WHERE id = ?').get(rx.lineId) as { fulfilled_qty_base: number }).fulfilled_qty_base).toBe(1)
    expect((h.db.prepare('SELECT COALESCE(SUM(qty_delta),0) AS q FROM stock_movements WHERE lot_id = ?').get(exact.lotId!) as { q: number }).q).toBe(49)
    expect((h.db.prepare('SELECT COALESCE(SUM(qty_delta),0) AS q FROM stock_movements WHERE lot_id = ?').get(source.lotId!) as { q: number }).q).toBe(100)
    expect(count(h, 'stock_movements', "type = 'sale' AND product_id = ? AND source_id = ?", exact.id, saleId)).toBe(1)
    expect(count(h, 'stock_movements', "type = 'sale' AND product_id = ?", source.id)).toBe(0)
    expect(count(h, 'audit_events', "action = 'rx_substitution.dispensed' AND entity_id = ?", subId)).toBe(1)
    // Invoice detail (cashier-readable) still carries the substitution reference and original product.
    const invoice = await request(h.app).get(`/api/sales/${saleId}`).set(authHeaders(s.cashier))
    expect(invoice.status).toBe(200)
    expect(invoice.body.lines[0].substitution).toMatchObject({ id: subId, originalProductName: SOURCE.name, replacementProductName: EXACT.name, prescriberApproval: { method: 'phone', reference: 'CALL-MD06-001' } })
    expect(invoice.body.sale.prescriptionReference).toBe(rx.reference)

    // A second dispense against the same verified substitution retains the same reference on a new invoice; remaining quantity decreases.
    const sold2 = await postSaleExact(h, s.cashier, exact.id, rx.rxId, 'md06-approved-sale-2', 2)
    expect(sold2.status, JSON.stringify(sold2.body)).toBe(200)
    expect(sold2.body.lines[0].substitution_id).toBe(subId)
    expect(sold2.body.lines[0].substitution.originalProductId).toBe(source.id)
    const rxAfter2 = (await request(h.app).get(`/api/prescriptions/${rx.rxId}`).set(authHeaders(s.pharmacist))).body
    expect(rxAfter2.lines[0]).toMatchObject({ fulfilled_qty_base: 3, remaining_qty_base: 7 })
    expect(rxAfter2.substitutions[0].dispenses).toHaveLength(2)
    expect(rxAfter2.substitutions[0].dispenses.map((d: any) => d.invoiceNo)).toEqual(expect.arrayContaining([invoiceNo, sold2.body.sale.invoice_no]))

    // A verified substitution cannot be rejected or edited; approved-row evidence is DB-immutable.
    expect((await rejectSub(h, s.pharmacist, subId)).status).toBe(409)
    expect((await rejectSub(h, s.pharmacist, subId)).body.error.code).toBe('RX_SUBSTITUTION_ALREADY_VERIFIED')
    expect(() => h.db.prepare("UPDATE rx_substitutions SET verification_note = 'tamper' WHERE id = ?").run(subId)).toThrowError(/RX_SUBSTITUTION_IMMUTABLE/)
    expect(() => h.db.prepare('DELETE FROM rx_substitutions WHERE id = ?').run(subId)).toThrowError(/RX_SUBSTITUTION_IMMUTABLE/)
    expect((h.db.prepare('SELECT verification_note, status FROM rx_substitutions WHERE id = ?').get(subId) as { verification_note: string; status: string }).status).toBe('verified')
  })
})

describe('MD-06 safety boundaries: H1 register retained, Schedule X/NDPS blocked, rejection/retry and evidence immutability', () => {
  it('dispenses a same-composition H1 replacement only through an approved+verified substitution, retains H1 register + prescription reference and blocks Schedule X/NDPS alternatives', async () => {
    const h = setup()
    const s = await loginRoles(h, ['owner', 'pharmacist', 'cashier', 'stock'])
    const h1Source = await createMdProduct(h, s.owner, { sku: 'MD06-H1-5', name: 'MD06 H1 Source', ingredient: 'Synthetic codeine', strength: '5 mg', schedule: 'h1', stock: { qty: 100, mrpPaise: 8000 } })
    const h1Alt = await createMdProduct(h, s.owner, { sku: 'MD06-H1-5-ALT', name: 'MD06 H1 Alt', brand: 'MD06 H1 Alt Labs', ingredient: 'Synthetic codeine', strength: '5 mg', schedule: 'h1', stock: { qty: 50, mrpPaise: 8500 } })
    const xAlt = await createMdProduct(h, s.owner, { sku: 'MD06-H1-5-X', name: 'MD06 H1 X Alt', ingredient: 'Synthetic codeine', strength: '5 mg', schedule: 'x', stock: { qty: 20, mrpPaise: 9000 } })
    const ndpsAlt = await createMdProduct(h, s.owner, { sku: 'MD06-H1-5-NDPS', name: 'MD06 H1 NDPS Alt', ingredient: 'Synthetic codeine', strength: '5 mg', schedule: 'ndps', stock: { qty: 20, mrpPaise: 9000 } })
    const rx = await createRxAndVerify(h, s, h1Source.id, { qtyBase: 10, reference: 'RX-MD06-H1-001', patientName: 'MD06 H1 Synthetic Patient', prescriberName: 'Dr MD06 H1 Synthetic' })

    // Reference lookup: X/NDPS are exact-composition but NOT permitted substitutions; only the active verified H1 alt is eligible.
    const ref = await request(h.app).get(`/api/composition-reference/search?productId=${h1Source.id}`).set(authHeaders(s.pharmacist))
    expect(ref.status).toBe(200)
    expect(ref.body.exactMatches.map((m: any) => m.product.id)).toEqual(expect.arrayContaining([h1Alt.id, xAlt.id, ndpsAlt.id]))
    expect(ref.body.exactMatches.find((m: any) => m.product.id === h1Alt.id).substitution).toMatchObject({ eligible: true, blockers: [] })
    expect(ref.body.exactMatches.find((m: any) => m.product.id === xAlt.id).substitution.blockers.map((b: any) => b.code)).toContain('SCHEDULE_UNSUPPORTED')
    expect(ref.body.exactMatches.find((m: any) => m.product.id === ndpsAlt.id).substitution.blockers.map((b: any) => b.code)).toContain('SCHEDULE_UNSUPPORTED')
    expect(ref.body.exactMatches.filter((m: any) => m.substitution.eligible).map((m: any) => m.product.id)).toEqual([h1Alt.id])

    // A Schedule X/NDPS replacement cannot be requested as a substitution (schedule must be preserved).
    for (const bad of [xAlt, ndpsAlt]) {
      const badReq = await requestSub(h, s.pharmacist, { prescriptionId: rx.rxId, prescriptionLineId: rx.lineId, replacementProductId: bad.id })
      expect(badReq.status, bad.name).toBe(409)
      expect(badReq.body.error.code).toBe('REPLACEMENT_NOT_PERMITTED')
      expect(badReq.body.error.details.blockers.map((b: { code: string }) => b.code)).toContain('SCHEDULE_UNSUPPORTED')
    }
    // Schedule X/NDPS sale remains blocked by the pre-existing gate (not routed via substitution).
    for (const bad of [xAlt, ndpsAlt]) {
      const badSale = await postSale(h, s.cashier, saleBody(bad.id, rx.rxId, `md06-schedule-block-${bad.sku}`, 1))
      expect(badSale.status, JSON.stringify(badSale.body)).toBe(409)
      expect(badSale.body.error.code).toBe('PRODUCT_BLOCKED')
      expect(badSale.body.error.details).toMatchObject({ productId: bad.id, schedule: bad.sku.includes('NDPS') ? 'ndps' : 'x', reason: bad.sku.includes('NDPS') ? 'NDPS_UNSUPPORTED' : 'SCHEDULE_X_UNSUPPORTED' })
    }
    expect(count(h, 'sales')).toBe(0)

    // Without a verified H1 substitution, the H1 alternative is blocked and no H1 register row is written.
    const blocked = await postSale(h, s.cashier, saleBody(h1Alt.id, rx.rxId, 'md06-h1-blocked'))
    expect(blocked.status).toBe(409)
    expect(blocked.body.error.code).toBe('RX_SUBSTITUTION_NOT_APPROVED')
    expect(count(h, 'h1_register')).toBe(0)

    const sub = await verifiedSubstitution(h, s, rx, h1Alt.id)
    const sold = await postSaleExact(h, s.cashier, h1Alt.id, rx.rxId, 'md06-h1-approved-sale', 1)
    expect(sold.status, JSON.stringify(sold.body)).toBe(200)
    expect(sold.body.lines[0]).toMatchObject({ product_id: h1Alt.id, schedule: 'h1', substitution_id: sub.id, substituted_for_product_id: h1Source.id, prescription_line_id: rx.lineId })
    expect(sold.body.lines[0].substitution).toMatchObject({ originalProductId: h1Source.id, originalProductName: 'MD06 H1 Source', replacementProductName: 'MD06 H1 Alt' })

    // H1 register logs the product actually dispensed (chosen replacement) and preserves the original prescription reference.
    const registerRows = h.db.prepare('SELECT * FROM h1_register ORDER BY rowid').all() as Array<Record<string, any>>
    expect(registerRows).toHaveLength(1)
    expect(registerRows[0]).toMatchObject({
      sale_id: sold.body.sale.id,
      sale_line_id: sold.body.lines[0].id,
      patient_name: 'MD06 H1 Synthetic Patient',
      prescriber_name: 'Dr MD06 H1 Synthetic',
      drug_name: 'MD06 H1 Alt',
      strength: '5 mg',
      quantity_base: 1,
      invoice_no: sold.body.sale.invoice_no,
      prescription_ref: 'RX-MD06-H1-001',
    })
    const registerApi = await request(h.app).get('/api/h1-register?from=2026-12-22&to=2026-12-22').set(authHeaders(s.pharmacist))
    expect(registerApi.status).toBe(200)
    expect(registerApi.body.items.map((r: any) => r.drug_name)).toContain('MD06 H1 Alt')
    // H1 register rows cannot be updated/deleted (pre-existing append-only triggers still enforced).
    expect(() => h.db.prepare("UPDATE h1_register SET drug_name = 'tampered' WHERE sale_id = ?").run(sold.body.sale.id)).toThrowError(/append-only|H1_REGISTER/i)
    // Prescription detail still shows the original H1 drug plus the substitution/dispense reference.
    const rxAfter = (await request(h.app).get(`/api/prescriptions/${rx.rxId}`).set(authHeaders(s.pharmacist))).body
    expect(rxAfter.lines[0]).toMatchObject({ product_id: h1Source.id, fulfilled_qty_base: 1, remaining_qty_base: 9 })
    expect(rxAfter.substitutions[0]).toMatchObject({ id: sub.id, originalProductId: h1Source.id, replacementProductId: h1Alt.id, status: 'verified' })
    expect(rxAfter.substitutions[0].dispenses[0]).toMatchObject({ saleId: sold.body.sale.id, invoiceNo: sold.body.sale.invoice_no, qtyBase: 1 })
  })

  it('rejects a pending substitution with a reason (blocking dispense), allows a fresh request after rejection, and enforces immutable original/chosen evidence at the DB boundary', async () => {
    const h = setup()
    const s = await loginRoles(h, ['owner', 'pharmacist', 'cashier', 'stock'])
    const source = await createMdProduct(h, s.owner, { ...SOURCE, stock: { qty: 100, mrpPaise: 8000 } })
    const exact = await createMdProduct(h, s.owner, { ...EXACT, stock: { qty: 50, mrpPaise: 8500 } })
    const rx = await createRxAndVerify(h, s, source.id, { qtyBase: 10 })
    const requested = await requestSub(h, s.pharmacist, { prescriptionId: rx.rxId, prescriptionLineId: rx.lineId, replacementProductId: exact.id, reason: 'Synthetic first request' })
    expect(requested.status).toBe(200)
    const firstId = requested.body.id as string
    // Identity fields and the original request cannot be rewritten even while pending; rows cannot be deleted.
    expect(() => h.db.prepare("UPDATE rx_substitutions SET replacement_product_id = ? WHERE id = ?").run(source.id, firstId)).toThrowError(/RX_SUBSTITUTION_IDENTITY_IMMUTABLE/)
    expect(() => h.db.prepare("UPDATE rx_substitutions SET original_product_snapshot_json = '{}' WHERE id = ?").run(firstId)).toThrowError(/RX_SUBSTITUTION_IDENTITY_IMMUTABLE/)
    expect(() => h.db.prepare("UPDATE rx_substitutions SET requested_by = 'someone-else' WHERE id = ?").run(firstId)).toThrowError(/RX_SUBSTITUTION_IDENTITY_IMMUTABLE/)
    expect(() => h.db.prepare('DELETE FROM rx_substitutions WHERE id = ?').run(firstId)).toThrowError(/RX_SUBSTITUTION_IMMUTABLE/)

    // Approval can be recorded, then the substitution rejected instead of verified; rejection requires a reason and allows retry.
    const approved = await approveSub(h, s.pharmacist, firstId)
    expect(approved.status).toBe(200)
    expect(approved.body.status).toBe('prescriber_approved')
    expect((await rejectSub(h, s.pharmacist, firstId, '')).status).toBe(400)
    expect((await rejectSub(h, s.cashier, firstId)).status).toBe(403)
    const rejected = await rejectSub(h, s.pharmacist, firstId, 'Synthetic prescriber declined the alternative')
    expect(rejected.status).toBe(200)
    expect(rejected.body).toMatchObject({ status: 'rejected', rejection: { reason: 'Synthetic prescriber declined the alternative', rejectedByName: expect.any(String), rejectedAt: '2026-12-22T09:00:00.000Z' }, nextStep: 'none' })
    expect(rejected.body.verification).toBeNull()
    // Rejected evidence is terminal & immutable; replaying rejection is idempotent.
    expect(() => h.db.prepare("UPDATE rx_substitutions SET status = 'verified' WHERE id = ?").run(firstId)).toThrowError(/RX_SUBSTITUTION_IMMUTABLE/)
    expect(() => h.db.prepare('DELETE FROM rx_substitutions WHERE id = ?').run(firstId)).toThrowError(/RX_SUBSTITUTION_IMMUTABLE/)
    expect((await rejectSub(h, s.pharmacist, firstId, 'Synthetic prescriber declined the alternative')).status).toBe(200)
    expect(count(h, 'audit_events', "action = 'rx_substitution.rejected'")).toBe(1)

    // Dispensing the replacement against this prescription is blocked; the latest rejection reason is surfaced.
    const blocked = await postSale(h, s.cashier, saleBody(exact.id, rx.rxId, 'md06-blocked-rejected'))
    expect(blocked.status).toBe(409)
    expect(blocked.body.error.code).toBe('RX_SUBSTITUTION_NOT_APPROVED')
    expect(blocked.body.error.details).toMatchObject({ reason: 'SUBSTITUTION_REJECTED', substitutionId: firstId, substitutionStatus: 'rejected' })
    // Verified substitution for the rejected row can never be created.
    expect((await verifySub(h, s.pharmacist, firstId)).status).toBe(409)
    expect(count(h, 'sales')).toBe(0)

    // A fresh request for the same line + replacement is allowed after rejection (unique-active guard only).
    const retry = await requestSub(h, s.pharmacist, { prescriptionId: rx.rxId, prescriptionLineId: rx.lineId, replacementProductId: exact.id, reason: 'Synthetic second request after rejection' })
    expect(retry.status, JSON.stringify(retry.body)).toBe(200)
    expect(retry.body.id).not.toBe(firstId)
    expect(retry.body.status).toBe('requested')
    expect(count(h, 'rx_substitutions')).toBe(2)
    // The rejected earlier row remains stored as evidence with its original request snapshot.
    expect((await request(h.app).get(`/api/composition-reference/substitutions/${firstId}`).set(authHeaders(s.pharmacist))).body).toMatchObject({ id: firstId, status: 'rejected', rejection: { reason: 'Synthetic prescriber declined the alternative' } })

    // Complete the retry: prescriber approval + pharmacist verification → sale succeeds and both rows remain referenced.
    const approved2 = await approveSub(h, s.pharmacist, retry.body.id, { reference: 'CALL-MD06-002', approvedAt: '2026-12-22T08:45:00.000Z' })
    expect(approved2.status, JSON.stringify(approved2.body)).toBe(200)
    const verified2 = await verifySub(h, s.pharmacist, retry.body.id)
    expect(verified2.status).toBe(200)
    const sold = await postSaleExact(h, s.cashier, exact.id, rx.rxId, 'md06-retry-sale')
    expect(sold.status, JSON.stringify(sold.body)).toBe(200)
    expect(sold.body.lines[0].substitution_id).toBe(retry.body.id)
    const rxAfter = (await request(h.app).get(`/api/prescriptions/${rx.rxId}`).set(authHeaders(s.pharmacist))).body
    expect(rxAfter.substitutions).toHaveLength(2)
    expect(rxAfter.substitutions.map((x: any) => [x.id, x.status])).toEqual(expect.arrayContaining([[firstId, 'rejected'], [retry.body.id, 'verified']]))
    expect(rxAfter.substitutions.find((x: any) => x.id === firstId).dispenses).toEqual([])
    expect(rxAfter.substitutions.find((x: any) => x.id === retry.body.id).dispenses).toHaveLength(1)
    expect((h.db.prepare('SELECT status FROM rx_substitutions WHERE id = ?').get(firstId) as { status: string }).status).toBe('rejected')
  })

  it('enforces approval chronology: a future/after-verification prescriber approval cannot be verified and blocks the sale', async () => {
    const h = setup()
    const s = await loginRoles(h, ['owner', 'pharmacist', 'cashier'])
    const source = await createMdProduct(h, s.owner, { ...SOURCE, stock: { qty: 100, mrpPaise: 8000 } })
    const exact = await createMdProduct(h, s.owner, { ...EXACT, stock: { qty: 50, mrpPaise: 8500 } })
    const pharmacistId = (h.db.prepare("SELECT id FROM users WHERE username = 'pharmacist'").get() as { id: string }).id

    // (1) Verify-time gate: approval_at (09:05Z) is later than pharmacist verification time (ctx.now = 09:00Z) → verify refused.
    const rx1 = await createRxAndVerify(h, s, source.id, { qtyBase: 10 })
    const req1 = await requestSub(h, s.pharmacist, { prescriptionId: rx1.rxId, prescriptionLineId: rx1.lineId, replacementProductId: exact.id, reason: 'Chronology verify repro' })
    expect(req1.status, JSON.stringify(req1.body)).toBe(200)
    h.db
      .prepare(
        `UPDATE rx_substitutions SET status = 'prescriber_approved', prescriber_approval_method = 'phone', prescriber_approval_reference = 'CALL-CHRONO-FUTURE',
           prescriber_approval_at = '2026-12-22T09:05:00.000Z', prescriber_approval_recorded_by = ?, prescriber_approval_recorded_at = '2026-12-22T09:05:00.000Z', updated_at = '2026-12-22T09:05:00.000Z'
         WHERE id = ?`,
      )
      .run(pharmacistId, req1.body.id)
    const verifyFuture = await verifySub(h, s.pharmacist, req1.body.id, { note: 'Should be refused' })
    expect(verifyFuture.status, JSON.stringify(verifyFuture.body)).toBe(409)
    expect(verifyFuture.body.error.code).toBe('APPROVAL_AFTER_VERIFICATION')
    expect(verifyFuture.body.error.details).toMatchObject({ substitutionId: req1.body.id, approvedAt: '2026-12-22T09:05:00.000Z', verifiedAt: '2026-12-22T09:00:00.000Z' })
    expect((h.db.prepare('SELECT status, verified_at FROM rx_substitutions WHERE id = ?').get(req1.body.id) as { status: string; verified_at: string | null })).toMatchObject({ status: 'prescriber_approved', verified_at: null })
    expect(count(h, 'audit_events', "action = 'rx_substitution.verified' AND entity_id = ?", req1.body.id)).toBe(0)
    // Correcting the pending approval time to <= verification time allows the separate pharmacist verification.
    h.db.prepare("UPDATE rx_substitutions SET prescriber_approval_at = '2026-12-22T08:30:00.000Z' WHERE id = ?").run(req1.body.id)
    const verified = await verifySub(h, s.pharmacist, req1.body.id)
    expect(verified.status, JSON.stringify(verified.body)).toBe(200)
    expect(verified.body.status).toBe('verified')

    // (2) Sale-time gate: a row whose recorded approval is after its verification (simulated tampered/legacy evidence) blocks the sale.
    const rx2 = await createRxAndVerify(h, s, source.id, { qtyBase: 10 })
    const req2 = await requestSub(h, s.pharmacist, { prescriptionId: rx2.rxId, prescriptionLineId: rx2.lineId, replacementProductId: exact.id, reason: 'Chronology sale repro' })
    expect(req2.status, JSON.stringify(req2.body)).toBe(200)
    h.db
      .prepare(
        `UPDATE rx_substitutions SET status = 'verified', verified_by = ?, verified_at = '2026-12-22T09:00:00.000Z',
           prescriber_approval_method = 'phone', prescriber_approval_reference = 'CALL-CHRONO-SALE', prescriber_approval_at = '2026-12-22T09:05:00.000Z',
           prescriber_approval_recorded_by = ?, prescriber_approval_recorded_at = '2026-12-22T09:05:00.000Z', updated_at = '2026-12-22T09:05:00.000Z'
         WHERE id = ?`,
      )
      .run(pharmacistId, pharmacistId, req2.body.id)
    const blocked = await postSale(h, s.cashier, saleBody(exact.id, rx2.rxId, 'md06-chrono-sale'))
    expect(blocked.status, JSON.stringify(blocked.body)).toBe(409)
    expect(blocked.body.error.code).toBe('RX_SUBSTITUTION_NOT_APPROVED')
    expect(blocked.body.error.details).toMatchObject({ reason: 'SUBSTITUTION_NO_LONGER_VALID', substitutionId: req2.body.id, originalProductId: source.id, replacementProductId: exact.id })
    expect(blocked.body.error.details.blockers.map((b: { code: string }) => b.code)).toContain('APPROVAL_AFTER_VERIFICATION')
    expect(count(h, 'sales')).toBe(0)
    expect((h.db.prepare('SELECT fulfilled_qty_base FROM prescription_lines WHERE id = ?').get(rx2.lineId) as { fulfilled_qty_base: number }).fulfilled_qty_base).toBe(0)
  })
})
