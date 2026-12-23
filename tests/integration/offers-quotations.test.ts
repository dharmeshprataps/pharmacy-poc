import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'
import { DEMO, authHeaders, login, makeHarness, type TestHarness } from '../helpers/app'
import { countRows, lotIdByBatch, productBySku, stateQty, userIdByUsername } from './staff-orders-fixtures'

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

afterEach(() => h.close())

type Session = Awaited<ReturnType<typeof login>>

const VITC = () => productBySku(h, 'DEMO-VITC-500').id
const PARA = () => productBySku(h, 'DEMO-PARA-500').id
const H1 = () => productBySku(h, 'DEMO-COLD-H1').id
const AZITH = () => productBySku(h, 'DEMO-AZITH-250').id

const VALID_FROM = '2026-12-01'
const VALID_TO = '2026-12-31'

async function createOffer(body: Record<string, unknown>, session: Session = owner) {
  return request(h.app).post('/api/offers').set(authHeaders(session)).send({ validFrom: VALID_FROM, validTo: VALID_TO, ...body })
}

async function quote(body: Record<string, unknown>, session: Session = cashier) {
  return request(h.app).post('/api/sales/quote').set(authHeaders(session)).send(body)
}

async function postSale(body: Record<string, unknown>, session: Session = cashier) {
  return request(h.app).post('/api/sales').set(authHeaders(session)).send(body)
}

async function createCustomer(body: Record<string, unknown>) {
  return request(h.app).post('/api/customers').set(authHeaders(cashier)).send(body)
}

function customerIdByName(name: string): string {
  return (h.db.prepare('SELECT id FROM customers WHERE name = ? ORDER BY rowid LIMIT 1').get(name) as { id: string }).id
}

async function createRx(opts: { productId: string; authorizedQtyBase: number; reference: string }) {
  const capture = await request(h.app)
    .post('/api/prescriptions')
    .set(authHeaders(cashier))
    .send({
      patient: { name: 'Synthetic POS11 Patient', age: 40, gender: 'M', phone: '9111100499', address: '1 Synthetic Lane' },
      prescriber: { name: 'Dr Synthetic Pos11', regNo: 'REG-POS11-1', address: '2 Clinic Road' },
      rxDate: '2026-12-20',
      reference: opts.reference,
      lines: [{ productId: opts.productId, authorizedQtyBase: opts.authorizedQtyBase, prescribedText: 'Synthetic POS-11 quotation line' }],
    })
  expect(capture.status).toBe(200)
  const verify = await request(h.app).post(`/api/prescriptions/${capture.body.id}/verify`).set(authHeaders(pharmacist)).send({})
  expect(verify.status).toBe(200)
  return { rxId: capture.body.id as string, lineId: capture.body.lines[0].id as string }
}

describe('POS-11 offers — management, validation and RBAC', () => {
  it('owner manages effective-dated rules; every role can view; invalid or blocked rules are refused; history is audited and append-only', async () => {
    // RBAC: only the owner holds offer.manage; others can read but cannot create/edit/archive.
    for (const session of [cashier, pharmacist, accountant, stock]) {
      const denied = await createOffer({ code: `NOPE-${Math.random().toString(36).slice(2, 6)}`, name: 'Nope', kind: 'customer_discount', discountBp: 500 }, session)
      expect(denied.status).toBe(403)
      const list = await request(h.app).get('/api/offers').set(authHeaders(session))
      expect(list.status).toBe(200)
    }

    // Create a senior-citizen Wellness rule: customer category + product category + min qty + cap + priority.
    const senior = await createOffer({
      code: 'senior20',
      name: 'Senior Wellness 20%',
      kind: 'customer_discount',
      description: 'Synthetic senior-citizen wellness discount',
      customerCategory: 'Senior_Citizen',
      productCategory: 'Wellness',
      minQtyUnits: 2,
      discountBp: 2000,
      maxDiscountPaise: 5000,
      priority: 5,
      stackable: true,
    })
    expect(senior.status).toBe(200)
    expect(senior.body).toMatchObject({
      code: 'SENIOR20',
      name: 'Senior Wellness 20%',
      kind: 'customer_discount',
      state: 'active',
      status: 'active',
      customerCategory: 'senior_citizen',
      productCategory: 'Wellness',
      minQtyUnits: 2,
      discountBp: 2000,
      maxDiscountPaise: 5000,
      priority: 5,
      stackable: true,
      validFrom: VALID_FROM,
      validTo: VALID_TO,
    })
    expect(senior.body.why).toContain('customer category “senior_citizen”')
    expect(senior.body.why).toContain('product category “Wellness”')
    expect(senior.body.why).toContain('min 2 sale units')
    expect(senior.body.why).toContain('capped at ₹50.00 per line')
    expect(senior.body.why).toContain('priority 5')
    expect(countRows(h, "SELECT COUNT(*) FROM audit_events WHERE action = 'offer.created' AND entity_id = ?", senior.body.id)).toBe(1)

    // Duplicate code (case-insensitive normalised) → 409.
    const dup = await createOffer({ code: 'Senior20', name: 'Duplicate', kind: 'customer_discount', discountBp: 500 })
    expect(dup.status).toBe(409)
    expect(dup.body.error.code).toBe('OFFER_CODE_EXISTS')

    // Validation: exactly one discount mechanism, valid range, code format.
    expect((await createOffer({ code: 'BAD1', name: 'Both', kind: 'customer_discount', discountBp: 500, flatPerUnitPaise: 100 })).body.error.code).toBe('INVALID_OFFER')
    expect((await createOffer({ code: 'BAD2', name: 'Neither', kind: 'customer_discount' })).body.error.code).toBe('INVALID_OFFER')
    expect((await createOffer({ code: 'BAD3', name: 'Range', kind: 'customer_discount', discountBp: 500, validFrom: '2026-12-31', validTo: '2026-12-01' })).body.error.code).toBe('OFFER_INVALID_RANGE')
    expect((await createOffer({ code: 'bad code!', name: 'Bad code', kind: 'customer_discount', discountBp: 500 })).status).toBe(400)

    // Prescription/schedule constraints: non-drug promotions may only target OTC non-Rx products;
    // even customer discounts cannot target blocked/unverified classifications.
    const promoOnH1 = await createOffer({ code: 'H1PROMO', name: 'H1 promo', kind: 'non_drug_promotion', productId: H1(), discountBp: 500 })
    expect(promoOnH1.status).toBe(409)
    expect(promoOnH1.body.error.code).toBe('OFFER_PRODUCT_NOT_NON_DRUG')
    const discountOnX = await createOffer({ code: 'XPROMO', name: 'X discount', kind: 'customer_discount', productId: productBySku(h, 'DEMO-CTRL-X').id, discountBp: 500 })
    expect(discountOnX.status).toBe(409)
    expect(discountOnX.body.error.code).toBe('OFFER_PRODUCT_BLOCKED')
    const discountOnUnverified = await createOffer({ code: 'UVPROMO', name: 'UV discount', kind: 'customer_discount', productId: productBySku(h, 'DEMO-UNVERIFIED').id, discountBp: 500 })
    expect(discountOnUnverified.body.error.code).toBe('OFFER_PRODUCT_BLOCKED')
    // A valid non-drug promotion targets a non-drug product/category.
    const promo = await createOffer({ code: 'WELLNESS5', name: 'Wellness 5%', kind: 'non_drug_promotion', productCategory: 'Wellness', discountBp: 500, stackable: true })
    expect(promo.status).toBe(200)
    // Per-product customer discount on an OTC product is allowed.
    const flat = await createOffer({ code: 'VITC5', name: 'Vitamin C ₹5 off per unit', kind: 'customer_discount', productId: VITC(), flatPerUnitPaise: 500 })
    expect(flat.status).toBe(200)
    // customer selector consistency
    const mismatch = await createOffer({ code: 'MISM', name: 'Mismatch', kind: 'customer_discount', customerId: customerIdByName('Demo Customer'), customerCategory: 'institution', discountBp: 500 })
    expect(mismatch.status).toBe(400)
    expect(mismatch.body.error.code).toBe('OFFER_CUSTOMER_SELECTOR_CONFLICT')

    // Expired / future offers are listed with their computed state, and can't be applied.
    const expired = await createOffer({ code: 'EXPIRED10', name: 'Expired 10%', kind: 'customer_discount', discountBp: 1000, validFrom: '2026-11-01', validTo: '2026-11-30' })
    expect(expired.body.state).toBe('expired')
    const future = await createOffer({ code: 'FUTURE10', name: 'Future 10%', kind: 'customer_discount', discountBp: 1000, validFrom: '2027-01-01', validTo: '2027-01-31' })
    expect(future.body.state).toBe('scheduled')

    // Update + audit (before/after); archive; archived offers are read-only and cannot be deleted.
    const updated = await request(h.app).patch(`/api/offers/${senior.body.id}`).set(authHeaders(owner)).send({ name: 'Senior Wellness 20% (revised)', maxDiscountPaise: 6000, priority: 6 })
    expect(updated.status).toBe(200)
    expect(updated.body).toMatchObject({ name: 'Senior Wellness 20% (revised)', maxDiscountPaise: 6000, priority: 6 })
    expect(countRows(h, "SELECT COUNT(*) FROM audit_events WHERE action = 'offer.updated' AND entity_id = ?", senior.body.id)).toBe(1)
    expect((await request(h.app).patch(`/api/offers/${senior.body.id}`).set(authHeaders(cashier)).send({ name: 'nope' })).status).toBe(403)
    expect((await request(h.app).post(`/api/offers/${promo.body.id}/archive`).set(authHeaders(cashier)).send({})).status).toBe(403)
    const archived = await request(h.app).post(`/api/offers/${promo.body.id}/archive`).set(authHeaders(owner)).send({})
    expect(archived.status).toBe(200)
    expect(archived.body).toMatchObject({ state: 'archived', status: 'archived' })
    expect((await request(h.app).patch(`/api/offers/${promo.body.id}`).set(authHeaders(owner)).send({ name: 'Edit archived' })).body.error.code).toBe('OFFER_ARCHIVED')
    expect(() => h.db.prepare('DELETE FROM discount_offers WHERE id = ?').run(expired.body.id)).toThrow(/cannot be deleted|archive instead/i)
    expect(countRows(h, "SELECT COUNT(*) FROM audit_events WHERE action = 'offer.archived' AND entity_id = ?", promo.body.id)).toBe(1)

    // List filters/search; state is computed against the store business date.
    const listed = await request(h.app).get('/api/offers?limit=50').set(authHeaders(accountant))
    expect(listed.status).toBe(200)
    expect(listed.body.businessDate).toBe('2026-12-22')
    const codes = listed.body.items.map((o: { code: string }) => o.code)
    expect(codes).toEqual(expect.arrayContaining(['SENIOR20', 'EXPIRED10', 'FUTURE10', 'WELLNESS5']))
    expect((await request(h.app).get('/api/offers?q=senior').set(authHeaders(owner))).body.items.map((o: { code: string }) => o.code)).toEqual(['SENIOR20'])
    expect((await request(h.app).get('/api/offers?kind=non_drug_promotion').set(authHeaders(owner))).body.items.map((o: { code: string }) => o.code)).toContain('WELLNESS5')
    expect((await request(h.app).get('/api/offers?status=archived').set(authHeaders(owner))).body.items.map((o: { code: string }) => o.code)).toEqual(['WELLNESS5'])
    expect((await request(h.app).get('/api/offers?status=bogus').set(authHeaders(owner))).status).toBe(400)
    expect((await request(h.app).get('/api/offers/no-such-offer').set(authHeaders(owner))).status).toBe(404)

    // Customer category is managed on the customer profile (used by offer eligibility).
    const seniorCustomer = await createCustomer({ name: 'Synthetic Senior', phone: '9000000301', type: 'individual', customerCategory: 'Senior_Citizen' })
    expect(seniorCustomer.status).toBe(200)
    expect(seniorCustomer.body).toMatchObject({ name: 'Synthetic Senior', customerCategory: 'senior_citizen' })
    const categoryChanged = await request(h.app).patch(`/api/customers/${seniorCustomer.body.id}`).set(authHeaders(cashier)).send({ customerCategory: 'staff' })
    expect(categoryChanged.status).toBe(200)
    expect(categoryChanged.body.customerCategory).toBe('staff')
    expect((await createCustomer({ name: 'Bad Category', phone: '9000000302', customerCategory: 'no!!' })).status).toBe(400)
  })
})

describe('POS-11 offers — acceptance scenario 1: apply allowed discount to eligible rows and show why', () => {
  it('applies a customer-category rule only to the eligible row, explains it, bypasses the cashier threshold only for the authorized offer part, and persists the snapshot', async () => {
    const seniorCustomer = await createCustomer({ name: 'Synthetic Senior', phone: '9000000301', type: 'individual', customerCategory: 'senior_citizen' })
    expect(seniorCustomer.status).toBe(200)
    const customerId = seniorCustomer.body.id as string

    const seniorOffer = await createOffer({
      code: 'SENIOR20',
      name: 'Senior Wellness 20%',
      kind: 'customer_discount',
      customerCategory: 'senior_citizen',
      productCategory: 'Wellness',
      minQtyUnits: 2,
      discountBp: 2000,
      priority: 5,
    })
    expect(seniorOffer.status).toBe(200)
    const offerId = seniorOffer.body.id as string

    const items = [
      { productId: VITC(), unitCode: 'pack', qtyUnits: 2 },
      { productId: PARA(), unitCode: 'pack', qtyUnits: 1 },
    ]

    // Baseline (explicit empty selection = no offers): plain catalogue pricing.
    const plain = await quote({ customerId, items, offerIds: [] })
    expect(plain.status).toBe(200)
    expect(plain.body.offers).toMatchObject({ mode: 'selected', applied: [], totalOfferDiscountPaise: 0 })
    expect(plain.body.totals).toMatchObject({ grossPaise: 11400, discountPaise: 0, totalPaise: 11400 })

    // Auto evaluation: only the Wellness row is eligible; the Analgesic row is untouched.
    const quoted = await quote({ customerId, items })
    expect(quoted.status).toBe(200)
    expect(quoted.body.offers.mode).toBe('auto')
    expect(quoted.body.offers.totalOfferDiscountPaise).toBe(1680)
    expect(quoted.body.offers.lineDiscounts).toEqual([1680, 0])
    expect(quoted.body.offers.available).toEqual([
      expect.objectContaining({ offerId, code: 'SENIOR20', eligibleLineIndexes: [0], applied: true, potentialDiscountPaise: 1680 }),
    ])
    expect(quoted.body.offers.applied).toHaveLength(1)
    expect(quoted.body.offers.applied[0]).toMatchObject({ offerId, code: 'SENIOR20', kind: 'customer_discount', discountPaise: 1680, exclusive: false })
    expect(quoted.body.offers.applied[0].lines).toEqual([
      expect.objectContaining({ lineIndex: 0, productId: VITC(), discountPaise: 1680, reason: expect.stringContaining('Senior Wellness 20%') }),
    ])
    expect(quoted.body.offers.applied[0].why).toContain('customer category “senior_citizen”')
    expect(quoted.body.offers.applied[0].why).toContain('product category “Wellness”')
    expect(quoted.body.offers.applied[0].why).toContain('min 2 sale units')

    // Pricing parity: the offer is just the authorized line discount through the same priceBill engine.
    expect(quoted.body.totals).toMatchObject({ grossPaise: 11400, discountPaise: 1680, offerDiscountPaise: 1680, taxablePaise: 8679, cgstPaise: 521, sgstPaise: 520, totalPaise: 9720 })
    expect(plain.body.totals.totalPaise - quoted.body.totals.totalPaise).toBe(1680)
    expect(quoted.body.lines[0]).toMatchObject({ productId: VITC(), grossPaise: 8400, discountPaise: 1680, offerDiscountPaise: 1680, taxablePaise: 6000, cgstPaise: 360, sgstPaise: 360, lineTotalPaise: 6720 })
    expect(quoted.body.lines[1]).toMatchObject({ productId: PARA(), grossPaise: 3000, discountPaise: 0, offerDiscountPaise: 0, taxablePaise: 2679, lineTotalPaise: 3000 })
    // 20% > the 10% cashier line threshold, but the offer is owner-authorized: no override is needed.
    expect(quoted.body.discount.violations).toEqual([])
    expect(quoted.body.discount).toMatchObject({ requiresOverride: false, canOverride: false })

    // A too-small quantity loses eligibility: auto → no discount; explicit → 409 OFFER_NOT_ELIGIBLE (price untouched).
    const tooSmall = [{ productId: VITC(), unitCode: 'pack', qtyUnits: 1 }]
    const autoSmall = await quote({ customerId, items: tooSmall })
    expect(autoSmall.status).toBe(200)
    expect(autoSmall.body.offers.applied).toEqual([])
    expect(autoSmall.body.totals.totalPaise).toBe(4200)
    const explicitSmall = await quote({ customerId, items: tooSmall, offerIds: [offerId] })
    expect(explicitSmall.status).toBe(409)
    expect(explicitSmall.body.error.code).toBe('OFFER_NOT_ELIGIBLE')
    expect(explicitSmall.body.error.details.selections[0].reasons).toContain('min_qty_not_met')

    // Post the sale as the cashier with the eligible offer (explicit selection) + cash for the discounted total.
    const sale = await postSale({
      idempotencyKey: 'pos11-offer-sale-1',
      customerId,
      items,
      offerIds: [offerId],
      tenders: [{ mode: 'cash', amountPaise: 9720 }],
    })
    expect(sale.status).toBe(200)
    expect(sale.body.sale).toMatchObject({ total_paise: 9720, gross_paise: 11400, discount_paise: 1680, taxable_paise: 8679, cgst_paise: 521, sgst_paise: 520, status: 'posted' })
    expect(sale.body.lines[0]).toMatchObject({ product_id: VITC(), discount_paise: 1680, offer_discount_paise: 1680, line_total_paise: 6720 })
    expect(sale.body.lines[1]).toMatchObject({ product_id: PARA(), discount_paise: 0, offer_discount_paise: 0, line_total_paise: 3000 })
    expect(sale.body.offers).toHaveLength(1)
    expect(sale.body.offers[0]).toMatchObject({ offerId, code: 'SENIOR20', name: 'Senior Wellness 20%', kind: 'customer_discount', discountPaise: 1680 })
    expect(sale.body.offers[0].lines).toEqual([expect.objectContaining({ lineIndex: 0, productId: VITC(), discountPaise: 1680, reason: expect.stringContaining('SENIOR20') })])
    expect(sale.body.offers[0].why).toContain('customer category “senior_citizen”')
    expect(sale.body.auditEvents.find((e: { action: string }) => e.action === 'sale.posted')).toBeTruthy()

    // Persistent audit/snapshot: sale_offers row, line offer column, audit "why".
    expect(countRows(h, 'SELECT COUNT(*) FROM sale_offers WHERE sale_id = ? AND offer_id = ?', sale.body.sale.id, offerId)).toBe(1)
    expect(countRows(h, 'SELECT COUNT(*) FROM sale_offers WHERE sale_id = ?', sale.body.sale.id)).toBe(1)
    expect(countRows(h, 'SELECT COUNT(*) FROM sale_offers WHERE offer_id = ?', offerId)).toBe(1)
    const audit = h.db.prepare("SELECT * FROM audit_events WHERE action = 'sale.posted' AND entity_id = ?").get(sale.body.sale.id) as Record<string, any>
    expect(JSON.parse(audit.after_json)).toMatchObject({ totalPaise: 9720, discountPaise: 1680, offerDiscountPaise: 1680 })
    expect(JSON.parse(audit.after_json).appliedOffers[0]).toMatchObject({ offerId, code: 'SENIOR20', discountPaise: 1680 })
    // Stock: Vitamin C 150 → 130; Para 120 → 110.
    expect(stateQty(h, lotIdByBatch(h, 'VC-A'), 'saleable')).toBe(130)
    expect(stateQty(h, lotIdByBatch(h, 'DP500-A'), 'saleable')).toBe(110)
    // Append-only applied-offer history.
    expect(() => h.db.prepare('DELETE FROM sale_offers WHERE sale_id = ?').run(sale.body.sale.id)).toThrow(/append-only/i)

    // An explicit empty offer selection sells at plain price (authorized discounts are opt-in/auto, never forced).
    const plainSale = await postSale({ idempotencyKey: 'pos11-offer-sale-plain', customerId, items, offerIds: [], tenders: [{ mode: 'cash', amountPaise: 11400 }] })
    expect(plainSale.status).toBe(200)
    expect(plainSale.body.sale.total_paise).toBe(11400)
    expect(plainSale.body.offers).toEqual([])
    expect(plainSale.body.lines[0].offer_discount_paise).toBe(0)

    // A different (retail) customer gets no senior discount; explicit selection is refused.
    const retailId = customerIdByName('Demo Customer')
    const retailQuote = await quote({ customerId: retailId, items })
    expect(retailQuote.status).toBe(200)
    expect(retailQuote.body.offers.applied).toEqual([])
    expect(retailQuote.body.totals.totalPaise).toBe(11400)
    const retailForced = await quote({ customerId: retailId, items, offerIds: [offerId] })
    expect(retailForced.status).toBe(409)
    expect(retailForced.body.error.code).toBe('OFFER_NOT_ELIGIBLE')
    expect(retailForced.body.error.details.selections[0].reasons).toContain('customer_category_mismatch')
    expect(countRows(h, 'SELECT COUNT(*) FROM sales')).toBe(2)
  })
})

describe('POS-11 offers — explicit selection resolves overlap by priority/exclusivity (architect fix)', () => {
  it('selecting an eligible exclusive plus a stackable (or two exclusives) applies the winner instead of returning OFFER_NOT_ELIGIBLE', async () => {
    const senior = await createCustomer({ name: 'Synthetic Senior', phone: '9000000301', type: 'individual', customerCategory: 'senior_citizen' })
    const seniorId = senior.body.id as string
    const stack = await createOffer({ code: 'SET-STACK5', name: 'Selected stackable 5%', kind: 'customer_discount', customerCategory: 'senior_citizen', productCategory: 'Wellness', discountBp: 500, priority: 1, stackable: true })
    const excl = await createOffer({ code: 'SET-EXCL15', name: 'Selected exclusive 15%', kind: 'customer_discount', customerCategory: 'senior_citizen', productCategory: 'Wellness', discountBp: 1500, priority: 10, stackable: false })
    const exclLow = await createOffer({ code: 'SET-EXCL20', name: 'Selected exclusive 20% (lower priority)', kind: 'customer_discount', customerCategory: 'senior_citizen', productCategory: 'Wellness', discountBp: 2000, priority: 5, stackable: false })
    for (const r of [stack, excl, exclLow]) expect(r.status).toBe(200)
    const items = [{ productId: VITC(), unitCode: 'pack', qtyUnits: 1 }] // gross 4200

    // Explicitly selecting both the exclusive and the stackable must NOT 409: exclusive wins alone.
    const bothQuote = await quote({ customerId: seniorId, items, offerIds: [stack.body.id, excl.body.id] })
    expect(bothQuote.status).toBe(200)
    expect(bothQuote.body.offers).toMatchObject({ mode: 'selected', rejected: [], hasIneligibleSelection: false, totalOfferDiscountPaise: 630 })
    expect(bothQuote.body.offers.applied.map((a: { code: string; discountPaise: number }) => [a.code, a.discountPaise])).toEqual([['SET-EXCL15', 630]])
    expect(bothQuote.body.offers.available).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'SET-EXCL15', applied: true, stackable: false }),
      expect.objectContaining({ code: 'SET-STACK5', applied: false, stackable: true }),
    ]))
    expect(bothQuote.body.offers.lineDiscounts).toEqual([630])
    expect(bothQuote.body.totals).toMatchObject({ discountPaise: 630, offerDiscountPaise: 630, totalPaise: 3570 })

    // Two explicitly selected exclusives: priority 10 (15%) beats priority 5 (20%); no rejection.
    const twoQuote = await quote({ customerId: seniorId, items, offerIds: [excl.body.id, exclLow.body.id] })
    expect(twoQuote.status).toBe(200)
    expect(twoQuote.body.offers).toMatchObject({ mode: 'selected', rejected: [], hasIneligibleSelection: false, totalOfferDiscountPaise: 630 })
    expect(twoQuote.body.offers.applied.map((a: { code: string }) => a.code)).toEqual(['SET-EXCL15'])
    expect(twoQuote.body.offers.available.map((a: { code: string; applied: boolean }) => [a.code, a.applied])).toEqual([['SET-EXCL15', true], ['SET-EXCL20', false], ['SET-STACK5', false]])
    expect(twoQuote.body.totals.totalPaise).toBe(3570)

    // Posting with the mixed explicit selection works and persists only the exclusive winner.
    const sale = await postSale({ idempotencyKey: 'pos11-explicit-overlap-sale', customerId: seniorId, items, offerIds: [stack.body.id, excl.body.id], tenders: [{ mode: 'cash', amountPaise: 3570 }] })
    expect(sale.status).toBe(200)
    expect(sale.body.sale.total_paise).toBe(3570)
    expect(sale.body.offers.map((o: { code: string }) => o.code)).toEqual(['SET-EXCL15'])
    expect(sale.body.lines[0]).toMatchObject({ offer_discount_paise: 630, discount_paise: 630 })

    // A genuinely ineligible id in the selection still rejects the whole selection; nothing is posted.
    const rnd = await createOffer({ code: 'SET-ARCHIVED', name: 'Archived rule', kind: 'customer_discount', customerCategory: 'senior_citizen', productCategory: 'Wellness', discountBp: 1000 })
    await request(h.app).post(`/api/offers/${rnd.body.id}/archive`).set(authHeaders(owner)).send({})
    const withArchived = await quote({ customerId: seniorId, items, offerIds: [excl.body.id, rnd.body.id] })
    expect(withArchived.status).toBe(409)
    expect(withArchived.body.error.code).toBe('OFFER_NOT_ELIGIBLE')
    expect(withArchived.body.error.details.selections.map((r: { offerId: string; reasons: string[] }) => [r.offerId, r.reasons])).toEqual([[rnd.body.id, ['offer_archived']]])
    expect((await postSale({ idempotencyKey: 'pos11-explicit-overlap-bad', customerId: seniorId, items, offerIds: [excl.body.id, rnd.body.id], tenders: [{ mode: 'cash', amountPaise: 3570 }] })).status).toBe(409)
    expect(countRows(h, 'SELECT COUNT(*) FROM sales')).toBe(1)
  })
})

describe('POS-11 offers — acceptance scenario 2: ineligible offers and unauthorized overrides never alter price', () => {
  it('expired / wrong-customer / wrong-category sales are refused without changing price, non-drug promos skip Rx rows, and only an owner can override manual discounts above the limit', async () => {
    const senior = await createCustomer({ name: 'Synthetic Senior', phone: '9000000301', type: 'individual', customerCategory: 'senior_citizen' })
    const seniorId = senior.body.id as string
    const expired = await createOffer({ code: 'EXPIRED10', name: 'Expired 10%', kind: 'customer_discount', discountBp: 1000, validFrom: '2026-11-01', validTo: '2026-11-30' })
    const expiredId = expired.body.id as string
    const institutionOffer = await createOffer({ code: 'INST15', name: 'Institution 15%', kind: 'customer_discount', customerCategory: 'institution', discountBp: 1500 })
    const institutionOfferId = institutionOffer.body.id as string
    const promo = await createOffer({ code: 'WELLNESS5', name: 'Wellness 5%', kind: 'non_drug_promotion', productCategory: 'Wellness', discountBp: 500 })
    const promoId = promo.body.id as string
    await createOffer({ code: 'FUTURE10', name: 'Future 10%', kind: 'customer_discount', discountBp: 1000, validFrom: '2027-01-01', validTo: '2027-01-31' })

    const retailId = customerIdByName('Demo Customer')

    // Expired or ineligible offers do not alter the price: auto has no applicable offer; explicit is 409 with reasons.
    const plainPara = await quote({ customerId: retailId, items: [{ productId: PARA(), unitCode: 'pack', qtyUnits: 1 }] })
    expect(plainPara.status).toBe(200)
    expect(plainPara.body.offers.applied).toEqual([])
    expect(plainPara.body.totals).toMatchObject({ discountPaise: 0, offerDiscountPaise: 0, totalPaise: 3000 })
    const expiredQuote = await quote({ customerId: retailId, items: [{ productId: PARA(), unitCode: 'pack', qtyUnits: 1 }], offerIds: [expiredId] })
    expect(expiredQuote.status).toBe(409)
    expect(expiredQuote.body.error.code).toBe('OFFER_NOT_ELIGIBLE')
    expect(expiredQuote.body.error.details.selections[0].reasons).toContain('offer_expired')
    const wrongCustomer = await quote({ customerId: retailId, items: [{ productId: PARA(), unitCode: 'pack', qtyUnits: 1 }], offerIds: [institutionOfferId] })
    expect(wrongCustomer.status).toBe(409)
    expect(wrongCustomer.body.error.details.selections[0].reasons).toContain('customer_category_mismatch')
    // Trying to post a sale with the expired offer is rejected and creates nothing at the plain price or otherwise.
    const expiredSale = await postSale({ idempotencyKey: 'pos11-expired-offer-sale', customerId: retailId, items: [{ productId: PARA(), unitCode: 'pack', qtyUnits: 1 }], offerIds: [expiredId], tenders: [{ mode: 'cash', amountPaise: 3000 }] })
    expect(expiredSale.status).toBe(409)
    expect(expiredSale.body.error.code).toBe('OFFER_NOT_ELIGIBLE')
    expect(countRows(h, 'SELECT COUNT(*) FROM sales')).toBe(0)
    expect(stateQty(h, lotIdByBatch(h, 'DP500-A'), 'saleable')).toBe(120)

    // Non-drug promotion: with mixed cart, only the non-drug line is discounted; the H1 line is untouched.
    const mixed = await quote({ customerId: retailId, items: [{ productId: VITC(), unitCode: 'pack', qtyUnits: 1 }, { productId: H1(), unitCode: 'pack', qtyUnits: 1 }] })
    expect(mixed.status).toBe(200)
    expect(mixed.body.offers.applied.map((a: { code: string }) => a.code)).toEqual(['WELLNESS5'])
    expect(mixed.body.offers.applied[0].discountPaise).toBe(210) // 5% of 4200
    expect(mixed.body.offers.applied[0].lines.map((l: { lineIndex: number }) => l.lineIndex)).toEqual([0])
    expect(mixed.body.lines[0]).toMatchObject({ offerDiscountPaise: 210, discountPaise: 210 })
    expect(mixed.body.lines[1]).toMatchObject({ productId: H1(), offerDiscountPaise: 0, discountPaise: 0 })
    expect(mixed.body.totals).toMatchObject({ offerDiscountPaise: 210, discountPaise: 210, totalPaise: 10490 })
    const rxOnly = await quote({ customerId: retailId, items: [{ productId: H1(), unitCode: 'pack', qtyUnits: 1 }], offerIds: [promoId] })
    expect(rxOnly.status).toBe(409)
    expect(rxOnly.body.error.code).toBe('OFFER_NOT_ELIGIBLE')
    expect(rxOnly.body.error.details.selections[0].reasons).toEqual(expect.arrayContaining(['not_non_drug']))

    // Unauthorized override rejected: cashier manual discount above the 10% line threshold → 403, nothing written.
    const overLimit = await postSale({
      idempotencyKey: 'pos11-manual-over-limit',
      customerId: retailId,
      items: [{ productId: PARA(), unitCode: 'pack', qtyUnits: 1, discountPaise: 400 }],
      tenders: [{ mode: 'cash', amountPaise: 2600 }],
    })
    expect(overLimit.status).toBe(403)
    expect(overLimit.body.error.code).toBe('DISCOUNT_THRESHOLD_EXCEEDED')
    expect(countRows(h, 'SELECT COUNT(*) FROM sales')).toBe(0)
    // Owner holds sale.discount.override: the same manual discount posts with the override recorded.
    const ownerOverride = await postSale({
      idempotencyKey: 'pos11-owner-override',
      customerId: retailId,
      items: [{ productId: PARA(), unitCode: 'pack', qtyUnits: 1, discountPaise: 400 }],
      tenders: [{ mode: 'cash', amountPaise: 2600 }],
    }, owner)
    expect(ownerOverride.status).toBe(200)
    expect(ownerOverride.body.sale).toMatchObject({ total_paise: 2600, discount_paise: 400 })
    const overrideAudit = h.db.prepare("SELECT * FROM audit_events WHERE action = 'sale.posted' AND entity_id = ?").get(ownerOverride.body.sale.id) as Record<string, any>
    expect(JSON.parse(overrideAudit.metadata_json).discountOverride).toMatchObject({ by: userIdByUsername(h, 'owner') })
    // Manual discount within the threshold still works for a cashier (existing behaviour unchanged).
    const withinLimit = await postSale({
      idempotencyKey: 'pos11-manual-within-limit',
      customerId: retailId,
      items: [{ productId: PARA(), unitCode: 'pack', qtyUnits: 1, discountPaise: 300 }],
      tenders: [{ mode: 'cash', amountPaise: 2700 }],
    })
    expect(withinLimit.status).toBe(200)
    expect(withinLimit.body.sale).toMatchObject({ total_paise: 2700, discount_paise: 300 })
    expect(withinLimit.body.offers).toEqual([])

    // Mixing a manual discount with an eligible offer on one line is allowed up to the gross; the
    // offer part stays outside the manual threshold (e.g. 5% promo + just-under-10% manual on 4200).
    const mixedSale = await postSale({
      idempotencyKey: 'pos11-mixed-manual-offer',
      customerId: seniorId,
      items: [{ productId: VITC(), unitCode: 'pack', qtyUnits: 1, discountPaise: 400 }],
      tenders: [{ mode: 'cash', amountPaise: 4200 - 210 - 400 }],
    })
    expect(mixedSale.status).toBe(200)
    expect(mixedSale.body.sale).toMatchObject({ discount_paise: 610, total_paise: 3590 })
    expect(mixedSale.body.lines[0]).toMatchObject({ offer_discount_paise: 210, discount_paise: 610 })
  })
})

describe('POS-11 institutional quotations — acceptance scenario 3: conversion revalidates prices and lot availability', () => {
  it('creates a negotiated quotation on the shared pricing engine, accepts, revalidates and converts it to a normal invoice once; invalid tender leaves it accepted', async () => {
    const clinicId = customerIdByName('Demo Clinic (Synthetic)')
    const items = [
      { productId: PARA(), unitCode: 'pack', qtyUnits: 2, unitPricePaise: 2800 },
      { productId: VITC(), unitCode: 'pack', qtyUnits: 1, discountPaise: 200, notes: 'Goodwill adjustment' },
    ]
    // Parity: the quotation total is exactly the shared sale quote for the same negotiated lines.
    const saleQuote = await quote({ customerId: clinicId, items, offerIds: [] })
    expect(saleQuote.status).toBe(200)

    const created = await request(h.app).post('/api/quotations').set(authHeaders(cashier)).send({
      idempotencyKey: 'pos11-quote-1',
      customerId: clinicId,
      validFrom: '2026-12-22',
      validUntil: '2026-12-31',
      notes: 'Synthetic institutional quote for Demo Clinic',
      terms: 'Valid for 10 days; subject to stock availability at billing',
      items,
      roundOff: false,
    })
    expect(created.status).toBe(200)
    expect(created.body).toMatchObject({
      quoteNo: 'QT-0001',
      status: 'open',
      state: 'open',
      expired: false,
      customerId: clinicId,
      validFrom: '2026-12-22',
      validUntil: '2026-12-31',
      canAccept: true,
      canConvert: false,
      canCancel: true,
      rxRequired: false,
      quotedTotalPaise: saleQuote.body.totals.totalPaise,
      quotedTaxablePaise: saleQuote.body.totals.taxablePaise,
    })
    expect(created.body.totals).toMatchObject(saleQuote.body.totals)
    expect(created.body.customer).toMatchObject({ name: 'Demo Clinic (Synthetic)', type: 'business', customerCategory: 'institution' })
    expect(created.body.lines).toHaveLength(2)
    expect(created.body.lines[0]).toMatchObject({ productId: PARA(), qtyUnits: 2, unitPricePaise: 2800, priceOverridden: true, discountPaise: 0 })
    expect(created.body.lines[1]).toMatchObject({ productId: VITC(), unitPricePaise: 4200, discountPaise: 200, notes: 'Goodwill adjustment' })
    const quoteId = created.body.id as string
    const quoteTotal = created.body.quotedTotalPaise as number
    expect(countRows(h, "SELECT COUNT(*) FROM audit_events WHERE action = 'quotation.created' AND entity_id = ?", quoteId)).toBe(1)

    // RBAC: owner/pharmacist/cashier manage quotations; stock clerk & accountant are read-only.
    for (const session of [stock, accountant]) {
      const denied = await request(h.app).post('/api/quotations').set(authHeaders(session)).send({ customerId: clinicId, validUntil: '2026-12-31', items })
      expect(denied.status).toBe(403)
      expect((await request(h.app).get('/api/quotations').set(authHeaders(session))).status).toBe(200)
    }
    expect((await request(h.app).post('/api/quotations').set(authHeaders(cashier)).send({ customerId: clinicId, validUntil: '2026-12-20', items })).status).toBe(400) // validUntil before validFrom (today)
    expect((await request(h.app).post('/api/quotations').set(authHeaders(cashier)).send({ customerId: clinicId, validUntil: '2026-12-31', items: [{ ...items[0], productId: PARA() }, { ...items[0], qtyUnits: 1 }] })).body.error.code).toBe('DUPLICATE_QUOTATION_LINE')
    expect((await request(h.app).post('/api/quotations').set(authHeaders(cashier)).send({ customerId: 'no-such-customer', validUntil: '2026-12-31', items })).status).toBe(404)

    // Open quote: can be edited (notes/validity), cannot convert before acceptance.
    const patched = await request(h.app).patch(`/api/quotations/${quoteId}`).set(authHeaders(cashier)).send({ notes: 'Synthetic institutional quote (updated note)', validUntil: '2027-01-05' })
    expect(patched.status).toBe(200)
    expect(patched.body).toMatchObject({ notes: 'Synthetic institutional quote (updated note)', validUntil: '2027-01-05' })
    expect(countRows(h, "SELECT COUNT(*) FROM audit_events WHERE action = 'quotation.updated' AND entity_id = ?", quoteId)).toBe(1)
    const earlyConvert = await request(h.app).post(`/api/quotations/${quoteId}/convert`).set(authHeaders(cashier)).send({ idempotencyKey: 'pos11-quote-convert-early', tenders: [{ mode: 'cash', amountPaise: quoteTotal }] })
    expect(earlyConvert.status).toBe(409)
    expect(earlyConvert.body.error.code).toBe('QUOTATION_NOT_ACCEPTED')

    // Acceptance: open → accepted (idempotent), then locked; audit written.
    const accepted = await request(h.app).post(`/api/quotations/${quoteId}/accept`).set(authHeaders(cashier)).send({ note: 'Synthetic clinic accepted by phone' })
    expect(accepted.status).toBe(200)
    expect(accepted.body).toMatchObject({ status: 'accepted', state: 'accepted', canAccept: false, canConvert: true, canCancel: true, acceptanceNote: 'Synthetic clinic accepted by phone' })
    expect(accepted.body.acceptedAt).toBeTruthy()
    expect(accepted.body.acceptedBy).toBe(userIdByUsername(h, 'cashier'))
    const acceptedAgain = await request(h.app).post(`/api/quotations/${quoteId}/accept`).set(authHeaders(cashier)).send({})
    expect(acceptedAgain.status).toBe(200)
    expect(acceptedAgain.body.acceptedAt).toBe(accepted.body.acceptedAt) // idempotent
    expect(countRows(h, "SELECT COUNT(*) FROM audit_events WHERE action = 'quotation.accepted' AND entity_id = ?", quoteId)).toBe(1)
    expect((await request(h.app).patch(`/api/quotations/${quoteId}`).set(authHeaders(cashier)).send({ notes: 'change after accept' })).body.error.code).toBe('QUOTATION_ACCEPTED_LOCKED')

    // Wrong tender → normal TENDER_MISMATCH, no sale, quotation stays accepted.
    const wrongTender = await request(h.app).post(`/api/quotations/${quoteId}/convert`).set(authHeaders(cashier)).send({ idempotencyKey: 'pos11-quote-convert-bad', tenders: [{ mode: 'cash', amountPaise: quoteTotal - 100 }] })
    expect(wrongTender.status).toBe(400)
    expect(wrongTender.body.error.code).toBe('TENDER_MISMATCH')
    expect(countRows(h, 'SELECT COUNT(*) FROM sales')).toBe(0)
    expect((await request(h.app).get(`/api/quotations/${quoteId}`).set(authHeaders(cashier))).body.status).toBe('accepted')

    // Convert: normal sale, linked quotation, negotiated price + discount preserved, no auto offers applied.
    const converted = await request(h.app).post(`/api/quotations/${quoteId}/convert`).set(authHeaders(cashier)).send({ idempotencyKey: 'pos11-quote-convert-ok', tenders: [{ mode: 'cash', amountPaise: quoteTotal }], notes: 'Billed against accepted quotation' })
    expect(converted.status).toBe(200)
    expect(converted.body.quotation).toMatchObject({ id: quoteId, status: 'converted', state: 'converted', canAccept: false, canConvert: false, canCancel: false, convertedSaleId: converted.body.sale.sale.id })
    expect(converted.body.quotation.convertedSale).toMatchObject({ invoiceNo: 'DEMO0001', totalPaise: quoteTotal, status: 'posted' })
    expect(converted.body.sale.sale).toMatchObject({ invoice_no: 'DEMO0001', total_paise: quoteTotal, status: 'posted', customer_id: clinicId })
    expect(converted.body.sale.sale.notes).toContain('Quotation QT-0001')
    expect(converted.body.sale.lines[0]).toMatchObject({ product_id: PARA(), unit_price_paise: 2800, discount_paise: 0, qty_units: 2, qty_base: 20, line_total_paise: 5600 })
    expect(converted.body.sale.lines[1]).toMatchObject({ product_id: VITC(), unit_price_paise: 4200, discount_paise: 200, qty_units: 1, line_total_paise: 4000 })
    expect(converted.body.sale.offers).toEqual([]) // quotation pricing is the agreed price; no offer was auto-applied
    expect(converted.body.sale.quotation).toMatchObject({ id: quoteId, quoteNo: 'QT-0001', status: 'converted' })
    expect(countRows(h, 'SELECT COUNT(*) FROM sales WHERE quotation_id = ?', quoteId)).toBe(1)
    expect(countRows(h, "SELECT COUNT(*) FROM audit_events WHERE action = 'quotation.converted' AND entity_id = ?", quoteId)).toBe(1)
    expect(countRows(h, 'SELECT COUNT(*) FROM sales')).toBe(1)
    // Returns/tax parity: quotation total equals the posted invoice total; stock moved exactly once.
    expect(converted.body.sale.sale.total_paise).toBe(quoteTotal)
    expect(stateQty(h, lotIdByBatch(h, 'DP500-A'), 'saleable')).toBe(100) // 120 − 20
    expect(stateQty(h, lotIdByBatch(h, 'VC-A'), 'saleable')).toBe(140) // 150 − 10

    // Idempotent replay returns the same sale; a new key on the converted quotation is refused.
    const replay = await request(h.app).post(`/api/quotations/${quoteId}/convert`).set(authHeaders(cashier)).send({ idempotencyKey: 'pos11-quote-convert-ok', tenders: [{ mode: 'cash', amountPaise: quoteTotal }], notes: 'Billed against accepted quotation' })
    expect(replay.status).toBe(200)
    expect(replay.body.sale.sale.id).toBe(converted.body.sale.sale.id)
    expect(replay.body.sale.sale.invoice_no).toBe('DEMO0001')
    expect(countRows(h, 'SELECT COUNT(*) FROM sales')).toBe(1)
    const again = await request(h.app).post(`/api/quotations/${quoteId}/convert`).set(authHeaders(cashier)).send({ idempotencyKey: 'pos11-quote-convert-new-key', tenders: [{ mode: 'cash', amountPaise: quoteTotal }] })
    expect(again.status).toBe(409)
    expect(again.body.error.code).toBe('QUOTATION_ALREADY_CONVERTED')
    expect((await request(h.app).post(`/api/quotations/${quoteId}/cancel`).set(authHeaders(cashier)).send({ reason: 'too late' })).body.error.code).toBe('QUOTATION_ALREADY_CONVERTED')

    // Cancel path (new quote): open → cancelled; accept/convert refused; list filter/search.
    const toCancel = await request(h.app).post('/api/quotations').set(authHeaders(cashier)).send({ customerId: clinicId, validUntil: '2026-12-31', items: [{ productId: PARA(), unitCode: 'pack', qtyUnits: 1 }] })
    expect(toCancel.status).toBe(200)
    expect(toCancel.body.quoteNo).toBe('QT-0002')
    const cancelled = await request(h.app).post(`/api/quotations/${toCancel.body.id}/cancel`).set(authHeaders(cashier)).send({ reason: 'Customer chose a different pack' })
    expect(cancelled.status).toBe(200)
    expect(cancelled.body).toMatchObject({ status: 'cancelled', state: 'cancelled', canAccept: false, canConvert: false, canCancel: false, cancelReason: 'Customer chose a different pack' })
    expect((await request(h.app).post(`/api/quotations/${toCancel.body.id}/accept`).set(authHeaders(cashier)).send({})).body.error.code).toBe('QUOTATION_CANCELLED')
    const list = await request(h.app).get('/api/quotations?limit=50').set(authHeaders(accountant))
    expect(list.status).toBe(200)
    expect(list.body.total).toBe(2)
    expect((await request(h.app).get('/api/quotations?status=converted').set(authHeaders(cashier))).body.items.map((q: { quoteNo: string }) => q.quoteNo)).toEqual(['QT-0001'])
    expect((await request(h.app).get('/api/quotations?q=QT-0002').set(authHeaders(cashier))).body.items[0].quoteNo).toBe('QT-0002')
    expect(list.body.items.find((q: { quoteNo: string }) => q.quoteNo === 'QT-0001').convertedSale).toMatchObject({ invoiceNo: 'DEMO0001', totalPaise: quoteTotal })
  })

  it('revalidates price basis, lot availability, validity and the Rx gate at conversion — failures leave the quotation accepted and post nothing', async () => {
    const clinicId = customerIdByName('Demo Clinic (Synthetic)')
    const retailId = customerIdByName('Demo Customer')

    // (a) Price changed since quote: 1 pack Para at catalogue MRP (DP500-A ₹30) → raise that lot's MRP.
    const priceQuote = await request(h.app).post('/api/quotations').set(authHeaders(cashier)).send({ customerId: retailId, validFrom: '2026-12-22', validUntil: '2026-12-31', items: [{ productId: PARA(), unitCode: 'pack', qtyUnits: 1 }] })
    expect(priceQuote.status).toBe(200)
    expect(priceQuote.body.lines[0].unitPricePaise).toBe(3000)
    const priceQuoteId = priceQuote.body.id as string
    expect((await request(h.app).post(`/api/quotations/${priceQuoteId}/accept`).set(authHeaders(cashier)).send({})).status).toBe(200)
    h.db.prepare("UPDATE lots SET mrp_paise = 3200 WHERE batch_no = 'DP500-A'").run()
    const changed = await request(h.app).post(`/api/quotations/${priceQuoteId}/convert`).set(authHeaders(cashier)).send({ idempotencyKey: 'pos11-reval-price', tenders: [{ mode: 'cash', amountPaise: 3000 }] })
    expect(changed.status).toBe(409)
    expect(changed.body.error.code).toBe('QUOTATION_PRICE_CHANGED')
    expect(changed.body.error.details).toMatchObject({ quotationId: priceQuoteId, quotedTotalPaise: 3000, currentTotalPaise: 3200 })
    expect(changed.body.error.details.changed).toEqual(expect.arrayContaining([expect.objectContaining({ field: 'unitPricePaise', quoted: 3000, current: 3200 })]))
    expect(countRows(h, 'SELECT COUNT(*) FROM sales')).toBe(0)
    expect((await request(h.app).get(`/api/quotations/${priceQuoteId}`).set(authHeaders(cashier))).body).toMatchObject({ status: 'accepted', canConvert: true })
    // Restore the MRP → the same accepted quotation can now convert (revalidation passes).
    h.db.prepare("UPDATE lots SET mrp_paise = 3000 WHERE batch_no = 'DP500-A'").run()
    const restored = await request(h.app).post(`/api/quotations/${priceQuoteId}/convert`).set(authHeaders(cashier)).send({ idempotencyKey: 'pos11-reval-price-ok', tenders: [{ mode: 'cash', amountPaise: 3000 }] })
    expect(restored.status).toBe(200)
    expect(restored.body.quotation.status).toBe('converted')
    expect(restored.body.sale.sale).toMatchObject({ total_paise: 3000, status: 'posted' })

    // (b) Stock short at posting: quoted 10 packs Vitamin C, then 6 packs are sold before conversion.
    const stockQuote = await request(h.app).post('/api/quotations').set(authHeaders(cashier)).send({ customerId: clinicId, validFrom: '2026-12-22', validUntil: '2026-12-31', items: [{ productId: VITC(), unitCode: 'pack', qtyUnits: 10 }] })
    expect(stockQuote.status).toBe(200)
    const stockQuoteId = stockQuote.body.id as string
    expect((await request(h.app).post(`/api/quotations/${stockQuoteId}/accept`).set(authHeaders(cashier)).send({})).status).toBe(200)
    const stockSale = await postSale({ idempotencyKey: 'pos11-reval-stock-sale', items: [{ productId: VITC(), unitCode: 'pack', qtyUnits: 6 }], tenders: [{ mode: 'cash', amountPaise: 25200 }] })
    expect(stockSale.status).toBe(200)
    expect(stateQty(h, lotIdByBatch(h, 'VC-A'), 'saleable')).toBe(90) // 150 − 60; quote needs 100
    const short = await request(h.app).post(`/api/quotations/${stockQuoteId}/convert`).set(authHeaders(cashier)).send({ idempotencyKey: 'pos11-reval-stock', tenders: [{ mode: 'cash', amountPaise: stockQuote.body.quotedTotalPaise }] })
    expect(short.status).toBe(409)
    expect(short.body.error.code).toBe('INSUFFICIENT_STOCK')
    expect((await request(h.app).get(`/api/quotations/${stockQuoteId}`).set(authHeaders(cashier))).body).toMatchObject({ status: 'accepted', canConvert: true })
    expect(countRows(h, "SELECT COUNT(*) FROM sales WHERE quotation_id = ?", stockQuoteId)).toBe(0)

    // (c) Expired quotation: cannot be accepted or converted.
    const expiredQuote = await request(h.app).post('/api/quotations').set(authHeaders(cashier)).send({ customerId: clinicId, validFrom: '2026-12-20', validUntil: '2026-12-21', items: [{ productId: PARA(), unitCode: 'pack', qtyUnits: 1 }] })
    expect(expiredQuote.status).toBe(200)
    expect(expiredQuote.body).toMatchObject({ state: 'expired', expired: true, canAccept: false, canConvert: false })
    const acceptExpired = await request(h.app).post(`/api/quotations/${expiredQuote.body.id}/accept`).set(authHeaders(cashier)).send({})
    expect(acceptExpired.status).toBe(409)
    expect(acceptExpired.body.error.code).toBe('QUOTATION_EXPIRED')
    const convertExpired = await request(h.app).post(`/api/quotations/${expiredQuote.body.id}/convert`).set(authHeaders(cashier)).send({ idempotencyKey: 'pos11-expired-convert', tenders: [{ mode: 'cash', amountPaise: 3000 }] })
    expect(convertExpired.status).toBe(409)
    expect(convertExpired.body.error.code).toBe('QUOTATION_EXPIRED')

    // (d) Rx gate at posting: a restricted H1 quotation needs a verified prescription at conversion.
    const rx = await createRx({ productId: H1(), authorizedQtyBase: 10, reference: 'RX-POS11-QUOTE-1' })
    const rxQuote = await request(h.app).post('/api/quotations').set(authHeaders(cashier)).send({ customerId: clinicId, validFrom: '2026-12-22', validUntil: '2026-12-31', items: [{ productId: H1(), unitCode: 'pack', qtyUnits: 1 }] })
    expect(rxQuote.status).toBe(200)
    expect(rxQuote.body).toMatchObject({ rxRequired: true, quotedTotalPaise: 6500 })
    const rxQuoteId = rxQuote.body.id as string
    expect((await request(h.app).post(`/api/quotations/${rxQuoteId}/accept`).set(authHeaders(cashier)).send({})).status).toBe(200)
    const noRx = await request(h.app).post(`/api/quotations/${rxQuoteId}/convert`).set(authHeaders(cashier)).send({ idempotencyKey: 'pos11-rx-missing', tenders: [{ mode: 'cash', amountPaise: 6500 }] })
    expect(noRx.status).toBe(409)
    expect(noRx.body.error.code).toBe('RX_REQUIRED')
    expect(countRows(h, "SELECT COUNT(*) FROM sales WHERE quotation_id = ?", rxQuoteId)).toBe(0)
    expect(countRows(h, 'SELECT COUNT(*) FROM h1_register')).toBe(0)
    const withRx = await request(h.app).post(`/api/quotations/${rxQuoteId}/convert`).set(authHeaders(cashier)).send({ idempotencyKey: 'pos11-rx-ok', tenders: [{ mode: 'cash', amountPaise: 6500 }], prescriptionId: rx.rxId })
    expect(withRx.status).toBe(200)
    expect(withRx.body.quotation.status).toBe('converted')
    expect(withRx.body.sale.sale).toMatchObject({ total_paise: 6500, prescription_id: rx.rxId })
    expect(withRx.body.sale.lines[0]).toMatchObject({ product_id: H1(), prescription_line_id: rx.lineId, qty_base: 10 })
    expect(countRows(h, 'SELECT COUNT(*) FROM h1_register WHERE sale_id = ?', withRx.body.sale.sale.id)).toBe(1)
    // The quotation conversion's invoice is one posted sale and respects total tender parity.
    const totalPosted = countRows(h, "SELECT COUNT(*) FROM sales WHERE status = 'posted'")
    expect(totalPosted).toBe(3) // restored price quote + stock sale + H1 quote
    expect(stateQty(h, lotIdByBatch(h, 'CC-H1-A'), 'saleable')).toBe(40)
  })
})
