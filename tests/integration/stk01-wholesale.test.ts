import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'
import { DEMO, authHeaders, login, makeHarness, type TestHarness } from '../helpers/app'
import { countRows, lotIdByBatch, productBySku, stateQty } from './staff-orders-fixtures'

vi.setConfig({ testTimeout: 120000, hookTimeout: 120000 })

let h: TestHarness
let owner: Awaited<ReturnType<typeof login>>
let pharmacist: Awaited<ReturnType<typeof login>>
let cashier: Awaited<ReturnType<typeof login>>
let stock: Awaited<ReturnType<typeof login>>
let accountant: Awaited<ReturnType<typeof login>>

const COMPANY = 'Demo Labs Pvt Ltd (synthetic)'
const BIZ_FROM = '2026-12-01'
const BIZ_TO = '2026-12-31'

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
const SYRUP = () => productBySku(h, 'DEMO-SYRUP-100').id
const PARA = () => productBySku(h, 'DEMO-PARA-500').id

async function createRule(body: Record<string, unknown>, session: Session = owner) {
  const r = await request(h.app).post('/api/wholesale/price-rules').set(authHeaders(session)).send({ effectiveFrom: BIZ_FROM, effectiveTo: BIZ_TO, ...body })
  return r
}
async function createScheme(body: Record<string, unknown>, session: Session = owner) {
  return request(h.app).post('/api/wholesale/schemes').set(authHeaders(session)).send({ effectiveFrom: BIZ_FROM, effectiveTo: BIZ_TO, ...body })
}
async function quote(body: Record<string, unknown>, session: Session = cashier) {
  const r = await request(h.app).post('/api/sales/quote').set(authHeaders(session)).send({ saleMode: 'wholesale', ...body })
  return r
}
async function postSale(body: Record<string, unknown>, session: Session = cashier) {
  return request(h.app).post('/api/sales').set(authHeaders(session)).send({ saleMode: 'wholesale', ...body })
}
async function createCustomer(body: Record<string, unknown>) {
  const r = await request(h.app).post('/api/customers').set(authHeaders(cashier)).send(body)
  return r
}
async function setPolicy(policy: string | null, opts: { reference?: string | null; attestation?: boolean; session?: Session } = {}) {
  const r = await request(h.app)
    .put('/api/wholesale/settings')
    .set(authHeaders(opts.session ?? owner))
    
    .send({ schemeGstPolicy: policy, policyReference: opts.reference === undefined ? (policy ? 'SYNTH-ACCT-2026-12-23' : null) : opts.reference, attestation: opts.attestation ?? true })
  return r
}
function customerIdByName(name: string): string {
  return (h.db.prepare('SELECT id FROM customers WHERE name = ? ORDER BY rowid LIMIT 1').get(name) as { id: string }).id
}
async function stockist(over: Record<string, unknown> = {}) {
  const res = await createCustomer({ name: 'Synthetic Stockist Party', phone: '9000000401', type: 'business', customerCategory: 'Stockist', stateCode: '27', creditLimitPaise: 5000000, ...over })
  expect(res.status).toBe(200)
  return res.body as { id: string; name: string; customerCategory: string }
}

/** Capture + verify a synthetic prescription authorising `authorizedQtyBase` base units of a product. */
async function createRx(opts: { productId: string; authorizedQtyBase: number; reference: string }) {
  const capture = await request(h.app)
    .post('/api/prescriptions')
    .set(authHeaders(cashier))
    .send({
      patient: { name: 'Synthetic STK01 Patient', age: 42, gender: 'M', phone: '9111100499', address: '1 Synthetic Lane' },
      prescriber: { name: 'Dr Synthetic STK01', regNo: 'REG-STK01-1', address: '2 Clinic Road' },
      rxDate: '2026-12-20',
      reference: opts.reference,
      lines: [{ productId: opts.productId, authorizedQtyBase: opts.authorizedQtyBase, prescribedText: 'Synthetic STK-01 wholesale line' }],
    })
  expect(capture.status).toBe(200)
  const verify = await request(h.app).post(`/api/prescriptions/${capture.body.id}/verify`).set(authHeaders(pharmacist)).send({})
  expect(verify.status).toBe(200)
  return { rxId: capture.body.id as string, lineId: capture.body.lines[0].id as string }
}

describe('STK-01 wholesale rules, trade schemes and synthetic GST policy — management, validation, RBAC, audit', () => {
  it('owner manages effective-dated price rules/schemes and the policy gate; other roles can only read; invalid inputs are refused', async () => {
    // ── RBAC: reads allowed for every role; mutations are owner-only (wholesale.rule.manage) ──
    const emptyRules = await request(h.app).get('/api/wholesale/price-rules').set(authHeaders(accountant))
    expect(emptyRules.status).toBe(200)
    expect(emptyRules.body.items).toEqual([])
    for (const s of [pharmacist, cashier, stock, accountant]) {
      expect((await createRule({ code: 'NOPE', name: 'Not allowed', basis: 'ptr', ratePaise: 1000 }, s)).status).toBe(403)
      expect((await createScheme({ code: 'NOPE', name: 'Not allowed', applyUnitCode: 'pack', paidQtyUnits: 1, freeQtyUnits: 1 }, s)).status).toBe(403)
      expect((await setPolicy('zero_value_free_supply', { session: s })).status).toBe(403)
    }
    expect(countRows(h, 'SELECT COUNT(*) FROM wholesale_price_rules')).toBe(0)
    expect(countRows(h, 'SELECT COUNT(*) FROM wholesale_trade_schemes')).toBe(0)

    // ── Policy defaults unconfigured; enabling needs a reference + explicit synthetic attestation ──
    const initialSettings = await request(h.app).get('/api/wholesale/settings').set(authHeaders(cashier))
    expect(initialSettings.status).toBe(200)
    expect(initialSettings.body).toMatchObject({ configured: false, schemeGstPolicy: null, policyReference: null, policyAttestedBy: null })
    expect(initialSettings.body.message).toContain('not configured')
    expect(initialSettings.body.supportedPolicies).toEqual([{ value: 'zero_value_free_supply', label: expect.any(String) }])
    const unsupported = await setPolicy('credit_note_magic')
    expect(unsupported.status).toBe(409)
    expect(unsupported.body.error.code).toBe('WHOLESALE_SCHEME_GST_POLICY_UNSUPPORTED')
    const noRef = await setPolicy('zero_value_free_supply', { reference: '' })
    expect(noRef.status).toBe(409)
    expect(noRef.body.error.code).toBe('WHOLESALE_POLICY_REFERENCE_REQUIRED')
    const noAttest = await setPolicy('zero_value_free_supply', { attestation: false })
    expect(noAttest.status).toBe(409)
    expect(noAttest.body.error.code).toBe('WHOLESALE_POLICY_ATTESTATION_REQUIRED')
    const enabled = await setPolicy('zero_value_free_supply', { reference: 'SYNTH-ACCT-2026-12-23' })
    expect(enabled.status).toBe(200)
    expect(enabled.body).toMatchObject({ configured: true, schemeGstPolicy: 'zero_value_free_supply', policyReference: 'SYNTH-ACCT-2026-12-23' })
    expect(enabled.body.policyAttestedBy).toBeTruthy()
    expect(enabled.body.message).toContain('not tax advice')
    // Clearing returns to the blocked unconfigured state explicitly.
    expect((await setPolicy(null)).body).toMatchObject({ configured: false, schemeGstPolicy: null, policyReference: null })

    // ── Price-rule validation & views ──
    expect((await createRule({ code: 'ZERO', name: 'Zero rate', basis: 'ptr', ratePaise: 0, productId: VITC() })).status).toBe(400) // zod: positive
    expect((await createRule({ code: 'BADUNIT', name: 'Bad unit', basis: 'ptr', ratePaise: 3000, productId: VITC(), rateUnitCode: 'box' })).body.error.code).toBe('WHOLESALE_RATE_UNIT_UNAVAILABLE')
    expect((await createRule({ code: 'SCOPE1', name: 'Both party scopes', basis: 'ptr', ratePaise: 3000, customerId: customerIdByName('Demo Customer'), customerCategory: 'retail' })).body.error.code).toBe('WHOLESALE_SCOPE_CONFLICT')
    expect((await createRule({ code: 'SCOPE2', name: 'Both product scopes', basis: 'ptr', ratePaise: 3000, productId: VITC(), productCategory: 'Wellness' })).body.error.code).toBe('WHOLESALE_SCOPE_CONFLICT')
    expect((await createRule({ code: 'BADRANGE', name: 'Bad range', basis: 'ptr', ratePaise: 3000, effectiveFrom: '2026-12-31', effectiveTo: '2026-12-01' })).body.error.code).toBe('WHOLESALE_INVALID_RANGE')
    const noRange = await createRule({ code: 'NORANGE', name: 'Bad date', basis: 'ptr', ratePaise: 3000, effectiveFrom: '2026-13-40' })
    expect(noRange.status).toBe(400)
    const rule = await createRule({
      code: 'ptr-vitc',
      name: 'VITC PTR',
      basis: 'ptr',
      customerId: customerIdByName('Demo Clinic (Synthetic)'),
      productId: VITC(),
      ratePaise: 33000,
      rateUnitCode: 'pack',
      discountBp: 500,
      priority: 20,
      notes: 'Synthetic PTR negotiation',
    })
    expect(rule.status).toBe(200)
    expect(rule.body).toMatchObject({ code: 'PTR-VITC', name: 'VITC PTR', basis: 'ptr', basisLabel: 'PTR', ratePaise: 33000, rateUnitCode: 'pack', discountBp: 500, priority: 20, state: 'active', status: 'active', customerId: customerIdByName('Demo Clinic (Synthetic)'), customerName: 'Demo Clinic (Synthetic)', productId: VITC(), productName: 'Demo Vitamin C' })
    expect(rule.body.why).toContain('PTR ₹330.00 per pack')
    expect(rule.body.why).toContain('5% trade discount')
    expect(rule.body.why).toContain('customer “Demo Clinic (Synthetic)”')
    expect(rule.body.why).toContain('product “Demo Vitamin C”')
    // Duplicate code (case-insensitive normalized) is refused.
    const dup = await createRule({ code: 'PTR-VITC', name: 'Dup', basis: 'ptr', ratePaise: 1000 })
    expect(dup.status).toBe(409)
    expect(dup.body.error.code).toBe('WHOLESALE_CODE_EXISTS')

    // Update + archive (never delete; no-delete trigger).
    const updated = await request(h.app).patch(`/api/wholesale/price-rules/${rule.body.id}`).set(authHeaders(owner)).send({ ratePaise: 32500, priority: 25 })
    expect(updated.status).toBe(200)
    expect(updated.body).toMatchObject({ ratePaise: 32500, priority: 25 })
    expect(updated.body.why).toContain('PTR ₹325.00 per pack')
    expect((await request(h.app).patch(`/api/wholesale/price-rules/${rule.body.id}`).set(authHeaders(cashier)).send({ ratePaise: 1 })).status).toBe(403)
    const future = await createRule({ code: 'FUTURE', name: 'Future rule', basis: 'wholesale_rate', ratePaise: 4000, productId: VITC(), effectiveFrom: '2027-01-01', effectiveTo: '2027-01-31' })
    expect(future.body.state).toBe('scheduled')
    const expired = await createRule({ code: 'OLD', name: 'Expired rule', basis: 'wholesale_rate', ratePaise: 4000, productId: VITC(), effectiveFrom: '2026-11-01', effectiveTo: '2026-11-30' })
    expect(expired.body.state).toBe('expired')
    const archived = await request(h.app).post(`/api/wholesale/price-rules/${future.body.id}/archive`).set(authHeaders(owner)).send({})
    expect(archived.status).toBe(200)
    expect(archived.body).toMatchObject({ status: 'archived', state: 'archived' })
    expect((await request(h.app).patch(`/api/wholesale/price-rules/${future.body.id}`).set(authHeaders(owner)).send({ ratePaise: 100 })).status).toBe(409)
    expect(() => h.db.prepare('DELETE FROM wholesale_price_rules WHERE id = ?').run(rule.body.id)).toThrow(/cannot be deleted/)
    const listed = await request(h.app).get('/api/wholesale/price-rules?limit=10').set(authHeaders(pharmacist))
    expect(listed.status).toBe(200)
    expect(listed.body.businessDate).toBe('2026-12-22')
    expect(listed.body.items.map((r: { code: string }) => r.code)).toEqual(expect.arrayContaining(['PTR-VITC', 'FUTURE', 'OLD']))
    expect((await request(h.app).get(`/api/wholesale/price-rules/${rule.body.id}`).set(authHeaders(stock))).body.code).toBe('PTR-VITC')

    // ── Trade-scheme validation & views ──
    expect((await createScheme({ code: 'BADMULT', name: 'Zero paid', applyUnitCode: 'pack', paidQtyUnits: 0, freeQtyUnits: 1 })).status).toBe(400)
    expect((await createScheme({ code: 'BADMULT2', name: 'Zero free', applyUnitCode: 'pack', paidQtyUnits: 10, freeQtyUnits: 0 })).status).toBe(400)
    expect((await createScheme({ code: 'BADUNIT', name: 'Bad scheme unit', productId: VITC(), applyUnitCode: 'box', paidQtyUnits: 10, freeQtyUnits: 1 })).body.error.code).toBe('WHOLESALE_SCHEME_UNIT_UNAVAILABLE')
    const scheme = await createScheme({ code: 'pack10+1', name: 'VITC 10 paid + 1 free (pack)', productId: VITC(), applyUnitCode: 'pack', paidQtyUnits: 10, freeQtyUnits: 1, priority: 10 })
    expect(scheme.status).toBe(200)
    expect(scheme.body).toMatchObject({ code: 'PACK10+1', name: 'VITC 10 paid + 1 free (pack)', productId: VITC(), productName: 'Demo Vitamin C', applyUnitCode: 'pack', paidQtyUnits: 10, freeQtyUnits: 1, state: 'active' })
    expect(scheme.body.why).toContain('10 paid + 1 free in pack')
    expect(scheme.body.why).toContain('any customer')
    const schemeUpdated = await request(h.app).patch(`/api/wholesale/schemes/${scheme.body.id}`).set(authHeaders(owner)).send({ freeQtyUnits: 2 })
    expect(schemeUpdated.status).toBe(200)
    expect(schemeUpdated.body.freeQtyUnits).toBe(2)
    const boxScheme = await createScheme({ code: 'box1+1', name: 'Syrup 1 box paid + 1 box free', productId: SYRUP(), applyUnitCode: 'box', paidQtyUnits: 1, freeQtyUnits: 1 })
    expect(boxScheme.status).toBe(200)
    const schemeArchived = await request(h.app).post(`/api/wholesale/schemes/${scheme.body.id}/archive`).set(authHeaders(owner)).send({})
    expect(schemeArchived.body).toMatchObject({ status: 'archived', state: 'archived' })
    expect((await request(h.app).patch(`/api/wholesale/schemes/${scheme.body.id}`).set(authHeaders(owner)).send({ freeQtyUnits: 1 })).status).toBe(409)
    expect(() => h.db.prepare('DELETE FROM wholesale_trade_schemes WHERE id = ?').run(boxScheme.body.id)).toThrow(/cannot be deleted/)
    expect((await request(h.app).get('/api/wholesale/schemes?status=active').set(authHeaders(accountant))).body.items.map((s: { code: string }) => s.code)).toEqual(['BOX1+1'])

    // ── Audit trail ──
    const audits = h.db.prepare("SELECT action, entity_type FROM audit_events WHERE action LIKE 'wholesale.%' ORDER BY rowid").all() as Array<{ action: string; entity_type: string }>
    const actions = audits.map((a) => a.action)
    for (const expected of ['wholesale.price_rule.created', 'wholesale.price_rule.updated', 'wholesale.price_rule.archived', 'wholesale.trade_scheme.created', 'wholesale.trade_scheme.updated', 'wholesale.trade_scheme.archived', 'wholesale.policy.updated']) {
      expect(actions, expected).toContain(expected)
    }
  })
})

describe('STK-01 acceptance — wholesale B2B order: PTR/party/company precedence, box + pack paid/free scheme, FEFO, credit and collection', () => {
  it('prices two products by deterministic precedence, posts paid+free atomically with immutable snapshots, and reconciles stock/COGS/tax/invoice/credit/collection', async () => {
    const party = await stockist()
    // Price rules: store default < company < product < party category < party-specific (ties by priority).
    const rules = [
      { code: 'DEFAULT', name: 'Store default', basis: 'wholesale_rate', ratePaise: 3900, priority: 1 },
      { code: 'COMPANY', name: 'Company PTR', basis: 'ptr', company: COMPANY, ratePaise: 3800, priority: 2 },
      { code: 'VITC-PRODUCT', name: 'VITC product PTR', basis: 'ptr', productId: VITC(), ratePaise: 3500, priority: 3 },
      { code: 'STOCKIST-RESP', name: 'Stockist party category price (Respiratory)', basis: 'party_price', customerCategory: 'stockist', productCategory: 'Respiratory', ratePaise: 3700, rateUnitCode: 'box', priority: 4 },
      { code: 'PARTY-VITC', name: 'Party-specific VITC price', basis: 'party_price', customerId: party.id, productId: VITC(), ratePaise: 3300, discountBp: 500, priority: 5 },
    ]
    for (const r of rules) expect((await createRule(r)).status, r.code).toBe(200)
    const packScheme = await createScheme({ code: 'PACK10+1', name: 'VITC 10 paid + 1 free (pack)', productId: VITC(), applyUnitCode: 'pack', paidQtyUnits: 10, freeQtyUnits: 1 })
    const boxScheme = await createScheme({ code: 'BOX1+1', name: 'Syrup 1 box paid + 1 box free', productId: SYRUP(), applyUnitCode: 'box', paidQtyUnits: 1, freeQtyUnits: 1 })
    expect(packScheme.status).toBe(200)
    expect(boxScheme.status).toBe(200)

    const items = [
      { productId: VITC(), unitCode: 'pack', qtyUnits: 10, tradeSchemeId: packScheme.body.id, freeQtyUnits: 1 },
      { productId: SYRUP(), unitCode: 'box', qtyUnits: 1, tradeSchemeId: boxScheme.body.id, freeQtyUnits: 1 },
    ]

    // ── Policy gate: free units blocked until the owner records the synthetic scheme GST policy ──
    const blockedQuote = await quote({ customerId: party.id, items })
    expect(blockedQuote.status).toBe(409)
    expect(blockedQuote.body.error.code).toBe('WHOLESALE_SCHEME_GST_POLICY_UNCONFIGURED')
    expect(blockedQuote.body.error.message).toContain('Wholesale pricing')
    // A paid-only wholesale quote needs no free-unit policy and still resolves rates.
    const paidOnlyQuote = await quote({ customerId: party.id, items: items.map(({ tradeSchemeId, freeQtyUnits, ...rest }) => rest) })
    expect(paidOnlyQuote.status).toBe(200)
    expect(paidOnlyQuote.body.wholesale.policy.configured).toBe(false)
    expect(paidOnlyQuote.body.wholesale.totals.freeQtyUnits).toBe(0)
    expect(paidOnlyQuote.body.lines.map((l: { unitPricePaise: number }) => l.unitPricePaise)).toEqual([3300, 3700]) // party-specific VITC; party-category Respiratory
    // Enable the synthetic policy with an auditable reference.
    expect((await setPolicy('zero_value_free_supply', { reference: 'SYNTH-ACCT-2026-12-23' })).status).toBe(200)

    // ── Quote: deterministic precedence + paid/free + eligible schemes + totals ──
    const quoted = await quote({ customerId: party.id, items })
    expect(quoted.status).toBe(200)
    const q = quoted.body
    expect(q.wholesale.saleMode).toBe('wholesale')
    expect(q.wholesale.policy).toMatchObject({ configured: true, schemeGstPolicy: 'zero_value_free_supply', policyReference: 'SYNTH-ACCT-2026-12-23' })
    // VITC: party-specific rule (3300/pack, 5% trade discount) beats product/company/default.
    expect(q.wholesale.lines[0]).toMatchObject({ basis: 'party_price', basisLabel: 'Party price', paidQtyUnits: 10, freeQtyUnits: 1, paidQtyBase: 100, freeQtyBase: 10, totalQtyBase: 110, unitPricePaise: 3300, ruleDiscountPaise: 1650 })
    expect(q.wholesale.lines[0].rule).toMatchObject({ code: 'PARTY-VITC', basis: 'party_price', ratePaise: 3300, rateUnitCode: 'pack', discountBp: 500 })
    expect(q.wholesale.lines[0].scheme).toMatchObject({ code: 'PACK10+1', paidQtyUnits: 10, freeQtyUnits: 1, applyUnitCode: 'pack' })
    expect(q.wholesale.lines[0].why).toContain('rule PARTY-VITC')
    expect(q.wholesale.lines[0].why).toContain('scheme PACK10+1: 10 paid + 1 free pack')
    // SYRUP: party-category Respiratory rule (party-specific tier > product/company/default).
    expect(q.wholesale.lines[1]).toMatchObject({ basis: 'party_price', paidQtyUnits: 1, freeQtyUnits: 1, paidQtyBase: 12, freeQtyBase: 12, totalQtyBase: 24, unitPricePaise: 3700, ruleDiscountPaise: 0 })
    expect(q.wholesale.lines[1].rule).toMatchObject({ code: 'STOCKIST-RESP', ratePaise: 3700, rateUnitCode: 'box' })
    expect(q.wholesale.lines[1].scheme).toMatchObject({ code: 'BOX1+1', applyUnitCode: 'box' })
    // Totals: paid value only; free units are zero-value under the recorded synthetic policy.
    expect(q.totals).toMatchObject({ grossPaise: 36700, discountPaise: 1650, offerDiscountPaise: 1650, taxablePaise: 31295, cgstPaise: 1878, sgstPaise: 1877, igstPaise: 0, totalPaise: 35050 })
    expect(q.wholesale.totals).toMatchObject({ billableQtyUnits: 11, freeQtyUnits: 2, totalPhysicalQtyBase: 134, billableQtyBase: 112, freeQtyBase: 22 })
    expect(q.wholesale.lines[0].eligibleSchemes.map((s: { code: string }) => s.code)).toEqual(['PACK10+1'])
    // No POS-11 retail offers are evaluated or applied in wholesale mode.
    expect(q.offers.applied).toEqual([])
    expect(q.offers.available).toEqual([])
    expect(countRows(h, 'SELECT COUNT(*) FROM discount_offers')).toBe(0)

    // ── Post on credit (within the party's limit); FEFO consumes paid+free base atomically ──
    const vitcLot = lotIdByBatch(h, 'VC-A')
    const syrupLot = lotIdByBatch(h, 'SY-A')
    expect(stateQty(h, vitcLot, 'saleable')).toBe(150)
    expect(stateQty(h, syrupLot, 'saleable')).toBe(24)
    const posted = await postSale({ idempotencyKey: 'stk01-main-order', customerId: party.id, items, tenders: [{ mode: 'credit', amountPaise: 35050 }] })
    expect(posted.status, JSON.stringify(posted.body)).toBe(200)
    const sale = posted.body
    expect(sale.sale).toMatchObject({ invoice_no: 'DEMO0001', total_paise: 35050, gross_paise: 36700, discount_paise: 1650, taxable_paise: 31295, cgst_paise: 1878, sgst_paise: 1877, igst_paise: 0, cogs_paise: 387, sale_mode: 'wholesale', wholesale_policy: 'zero_value_free_supply', wholesale_policy_reference: 'SYNTH-ACCT-2026-12-23' })
    expect(sale.wholesale).toEqual({ saleMode: 'wholesale', policy: 'zero_value_free_supply', policyReference: 'SYNTH-ACCT-2026-12-23' })
    expect(sale.offers).toEqual([])
    // Line 1: VITC 10 paid + 1 free pack; lot allocation total = 110 base; COGS = 110 × 2.1 paise = 231.
    expect(sale.lines[0]).toMatchObject({ product_id: VITC(), unit_code: 'pack', qty_units: 10, qty_base: 110, paid_qty_units: 10, free_qty_units: 1, paid_qty_base: 100, free_qty_base: 10, unit_price_paise: 3300, unit_mrp_paise: 4200, gross_paise: 33000, discount_paise: 1650, offer_discount_paise: 1650, taxable_paise: 27991, cgst_paise: 1680, sgst_paise: 1679, line_total_paise: 31350, cogs_paise: 231, price_basis: 'party_price', price_rule_code: 'PARTY-VITC', price_rule_name: 'Party-specific VITC price', price_rule_rate_paise: 3300, price_rule_rate_unit: 'pack', price_rule_discount_bp: 500, trade_scheme_code: 'PACK10+1', trade_scheme_name: 'VITC 10 paid + 1 free (pack)', scheme_gst_policy: 'zero_value_free_supply', override_reason: null, override_by: null })
    // Line 2: SYRUP 1 paid + 1 free box (box = 12 bottles) → 24 base; COGS = 24 × 6.5 paise = 156.
    expect(sale.lines[1]).toMatchObject({ product_id: SYRUP(), unit_code: 'box', qty_units: 1, qty_base: 24, paid_qty_units: 1, free_qty_units: 1, paid_qty_base: 12, free_qty_base: 12, unit_price_paise: 3700, unit_mrp_paise: 132000, gross_paise: 3700, discount_paise: 0, taxable_paise: 3304, cgst_paise: 198, sgst_paise: 198, line_total_paise: 3700, cogs_paise: 156, price_basis: 'party_price', price_rule_code: 'STOCKIST-RESP', trade_scheme_code: 'BOX1+1', scheme_gst_policy: 'zero_value_free_supply' })
    // Lot allocation: full physical base (paid+free) removed once via FEFO from the single lots.
    expect(sale.lines[0].lots.map((l: { batch_snapshot: string; qty_base: number }) => [l.batch_snapshot, l.qty_base])).toEqual([['VC-A', 110]])
    expect(sale.lines[1].lots.map((l: { batch_snapshot: string; qty_base: number }) => [l.batch_snapshot, l.qty_base])).toEqual([['SY-A', 24]])
    expect(stateQty(h, vitcLot, 'saleable')).toBe(40)
    expect(stateQty(h, syrupLot, 'saleable')).toBe(0)
    expect(countRows(h, 'SELECT COUNT(*) FROM sale_offers')).toBe(0)
    expect(countRows(h, 'SELECT COUNT(*) FROM stock_movements WHERE source_id = ?', sale.sale.id)).toBe(2)
    // Immutable snapshot: sale_offers unused; audit records the wholesale basis/scheme/paid-free snapshot.
    const postedAudit = h.db.prepare("SELECT after_json, metadata_json FROM audit_events WHERE action = 'sale.posted' AND entity_id = ?").get(sale.sale.id) as { after_json: string; metadata_json: string }
    const after = JSON.parse(postedAudit.after_json)
    expect(after).toMatchObject({ saleMode: 'wholesale', wholesalePolicy: 'zero_value_free_supply', wholesalePolicyReference: 'SYNTH-ACCT-2026-12-23' })
    expect(after.wholesaleLines).toHaveLength(2)
    expect(after.wholesaleLines[0]).toMatchObject({ basis: 'party_price', priceRuleCode: 'PARTY-VITC', tradeSchemeCode: 'PACK10+1', paidQtyUnits: 10, freeQtyUnits: 1, paidQtyBase: 100, freeQtyBase: 10, unitPricePaise: 3300, schemeGstPolicy: 'zero_value_free_supply' })

    // ── Credit ledger + collection receipt reconciliation (existing finance path) ──
    const creditEntries = h.db.prepare("SELECT * FROM ledger_entries WHERE party_type = 'customer' AND party_id = ? AND doc_id = ? ORDER BY rowid").all(party.id, sale.sale.id) as Array<Record<string, any>>
    expect(creditEntries).toHaveLength(1)
    expect(creditEntries[0]).toMatchObject({ entry_type: 'sale', doc_type: 'sale', doc_id: sale.sale.id, amount_paise: 35050 }) // positive = amount due from customer
    const outstandingBefore = h.db.prepare("SELECT COALESCE(SUM(amount_paise), 0) AS due FROM ledger_entries WHERE party_type = 'customer' AND party_id = ?").get(party.id) as { due: number }
    expect(Number(outstandingBefore.due)).toBe(35050)
    expect(countRows(h, 'SELECT COUNT(*) FROM sales WHERE customer_id = ?', party.id)).toBe(1)

    const receipt = await request(h.app).post('/api/payments').set(authHeaders(owner)).send({ partyType: 'customer', partyId: party.id, amountPaise: 35050, mode: 'cash', reference: 'STK01-RECEIPT-1', idempotencyKey: 'stk01-main-receipt' })
    expect(receipt.status, JSON.stringify(receipt.body)).toBe(200)
    const receiptId = receipt.body.payment?.id ?? receipt.body.id
    expect(receiptId).toBeTruthy()
    const afterPayment = h.db.prepare("SELECT COALESCE(SUM(amount_paise), 0) AS due FROM ledger_entries WHERE party_type = 'customer' AND party_id = ?").get(party.id) as { due: number }
    expect(Number(afterPayment.due)).toBe(0)
    const allocations = h.db.prepare('SELECT * FROM allocations WHERE payment_id = ?').all(receiptId) as Array<Record<string, any>>
    expect(allocations.length).toBeGreaterThanOrEqual(1)
    expect(allocations.some((a) => a.entry_id === creditEntries[0].id && Number(a.amount_paise) === 35050)).toBe(true)
    // The receipt is listed against the party and its allocation settles the invoice.
    const paymentsList = await request(h.app).get(`/api/payments?partyType=customer&partyId=${party.id}`).set(authHeaders(accountant))
    expect(paymentsList.status).toBe(200)
    expect(paymentsList.body.items.some((p: { id: string }) => p.id === receiptId)).toBe(true)

    // ── Immutability: changing the rule after posting never changes the invoice snapshot ──
    await request(h.app).patch(`/api/wholesale/price-rules/${q.wholesale.lines[0].rule.id}`).set(authHeaders(owner)).send({ ratePaise: 99900, discountBp: 0 })
    const again = await request(h.app).get(`/api/sales/${sale.sale.id}`).set(authHeaders(accountant))
    expect(again.status).toBe(200)
    expect(again.body.lines[0]).toMatchObject({ unit_price_paise: 3300, gross_paise: 33000, discount_paise: 1650, line_total_paise: 31350, price_rule_rate_paise: 3300, price_rule_discount_bp: 500, trade_scheme_code: 'PACK10+1' })
    expect(again.body.sale.total_paise).toBe(35050)

    // ── Paired paid/free visibility on the invoice/receipt (architect item 1; reviewer-4 finding #1) ──
    // JSON receipt carries the full paid/free + basis/rule/scheme/policy snapshot.
    const receiptJson = await request(h.app).get(`/api/sales/${sale.sale.id}/receipt?format=json`).set(authHeaders(owner))
    expect(receiptJson.status).toBe(200)
    const rj = receiptJson.body.receipt ?? receiptJson.body
    expect(rj.wholesale).toEqual({ saleMode: 'wholesale', policy: 'zero_value_free_supply', policyReference: 'SYNTH-ACCT-2026-12-23' })
    expect(rj.lines[0]).toMatchObject({ qtyUnits: 10, paidQtyUnits: 10, freeQtyUnits: 1, qtyBase: 110, paidQtyBase: 100, freeQtyBase: 10, priceBasis: 'party_price', priceRuleCode: 'PARTY-VITC', tradeSchemeCode: 'PACK10+1', schemeGstPolicy: 'zero_value_free_supply', unitPricePaise: 3300, totalPaise: 31350 })
    expect(rj.lines[1]).toMatchObject({ qtyUnits: 1, paidQtyUnits: 1, freeQtyUnits: 1, qtyBase: 24, paidQtyBase: 12, freeQtyBase: 12, priceBasis: 'party_price', priceRuleCode: 'STOCKIST-RESP', tradeSchemeCode: 'BOX1+1', schemeGstPolicy: 'zero_value_free_supply', unitPricePaise: 3700, totalPaise: 3700 })
    // A4 and thermal receipts explicitly show paid + free units, paid/free/total base, basis, rule, scheme and the policy note.
    const receiptA4 = await request(h.app).get(`/api/sales/${sale.sale.id}/receipt?format=a4`).set(authHeaders(owner))
    expect(receiptA4.status).toBe(200)
    const a4 = String(receiptA4.body.html ?? receiptA4.text ?? '')
    for (const expected of ['10 pack + 1 free', '100 paid + 10 free = 110 base', 'Basis Party price (PARTY-VITC)', 'Scheme PACK10+1', '1 box + 1 free', '12 paid + 12 free = 24 base', 'Basis Party price (STOCKIST-RESP)', 'Scheme BOX1+1', 'Wholesale invoice', 'Scheme GST policy: zero_value_free_supply', 'ref SYNTH-ACCT-2026-12-23']) {
      expect(a4, expected).toContain(expected)
    }
    const receiptThermal = await request(h.app).get(`/api/sales/${sale.sale.id}/receipt?format=thermal&width=80mm`).set(authHeaders(owner))
    expect(receiptThermal.status).toBe(200)
    const thermal = String(receiptThermal.body.html ?? receiptThermal.text ?? '')
    // Thermal previously printed only "10 pack @ ₹33.00" (free pack absent); now paid + free + basis/scheme appear.
    for (const expected of ['10 pack + 1 free', '1 box + 1 free', 'Basis Party price (PARTY-VITC)', 'Scheme PACK10+1', '100 paid + 10 free = 110 base', 'Wholesale invoice']) {
      expect(thermal, expected).toContain(expected)
    }
    // ── Idempotent replay: same key returns the same invoice, no second stock deduction/sale ──
    const replay = await postSale({ idempotencyKey: 'stk01-main-order', customerId: party.id, items, tenders: [{ mode: 'credit', amountPaise: 35050 }] })
    expect(replay.status).toBe(200)
    expect(replay.body.sale.id).toBe(sale.sale.id)
    expect(countRows(h, 'SELECT COUNT(*) FROM sales')).toBe(1)
    expect(stateQty(h, vitcLot, 'saleable')).toBe(40)
    // A new key with the same lines is a new sale but cannot exceed remaining stock for the free units (11 packs > 4 packs left).
    const afterStock = await postSale({ idempotencyKey: 'stk01-main-order-2', customerId: party.id, items, tenders: [{ mode: 'credit', amountPaise: 35050 }] })
    expect(afterStock.status).toBe(409)
    expect(['INSUFFICIENT_STOCK', 'STOCK_CONFLICT']).toContain(afterStock.body.error.code)
    expect(countRows(h, 'SELECT COUNT(*) FROM sales')).toBe(1)
    expect(stateQty(h, vitcLot, 'saleable')).toBe(40)
  })
})

describe('STK-01 wholesale — invalid transactions, overrides, credit limit, blocked stock and rollback leave state unchanged', () => {
  it('blocks unresolved/ambiguous rates, scheme/policy violations, unauthorized or bad overrides, credit-limit excess and stock-for-free; only valid owner override posts', async () => {
    const party = await stockist({ name: 'Synthetic Stockist B', phone: '9000000402', creditLimitPaise: 500000 })
    const acctBefore = () => ({
      sales: countRows(h, 'SELECT COUNT(*) FROM sales'),
      stock: stateQty(h, lotIdByBatch(h, 'VC-A'), 'saleable'),
      ledger: countRows(h, 'SELECT COUNT(*) FROM ledger_entries'),
      cash: countRows(h, 'SELECT COUNT(*) FROM cash_movements'),
    })
    const initial = acctBefore()
    const vitc = VITC()
    const syrup = SYRUP()

    // (a) No rule → blocked, never an MRP fallback.
    let res = await quote({ customerId: party.id, items: [{ productId: vitc, unitCode: 'pack', qtyUnits: 1 }] })
    expect(res.status).toBe(409)
    expect(res.body.error.code).toBe('WHOLESALE_RATE_UNRESOLVED')
    // A rule whose rate unit is not available for this product is not usable → still unresolved.
    const badUnit = await createRule({ code: 'WELL-BOX', name: 'Wellness priced per box', basis: 'ptr', productCategory: 'Wellness', rateUnitCode: 'box', ratePaise: 30000 })
    expect(badUnit.status).toBe(200)
    res = await quote({ customerId: party.id, items: [{ productId: vitc, unitCode: 'pack', qtyUnits: 1 }] })
    expect(res.status).toBe(409)
    expect(res.body.error.code).toBe('WHOLESALE_RATE_UNRESOLVED')
    await request(h.app).post(`/api/wholesale/price-rules/${badUnit.body.id}/archive`).set(authHeaders(owner)).send({})

    // Valid company-level pack PTR (applies to any Demo Labs product with a pack unit).
    const companyRule = await createRule({ code: 'COMPANY-PACK', name: 'Company PTR (pack)', basis: 'ptr', company: COMPANY, rateUnitCode: 'pack', ratePaise: 3300 })
    expect(companyRule.status).toBe(200)
    res = await quote({ customerId: party.id, items: [{ productId: vitc, unitCode: 'pack', qtyUnits: 1 }] })
    expect(res.status).toBe(200)
    expect(res.body.wholesale.lines[0]).toMatchObject({ basis: 'ptr', basisLabel: 'PTR', unitPricePaise: 3300, ruleDiscountPaise: 0, freeQtyUnits: 0 })
    expect(res.body.wholesale.lines[0].rule).toMatchObject({ code: 'COMPANY-PACK', basis: 'ptr', ratePaise: 3300, rateUnitCode: 'pack' })

    // (b) Retail/wholesale separation & unsupported wholesale inputs.
    const scheme = await createScheme({ code: 'PACK10+1', name: 'VITC 10 paid + 1 free (pack)', productId: vitc, applyUnitCode: 'pack', paidQtyUnits: 10, freeQtyUnits: 1 })
    expect(scheme.status).toBe(200)
    // Retail mode must not accept wholesale-only line fields.
    res = await request(h.app).post('/api/sales/quote').set(authHeaders(cashier)).send({ customerId: party.id, items: [{ productId: vitc, unitCode: 'pack', qtyUnits: 1, tradeSchemeId: scheme.body.id }] })
    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('WHOLESALE_MODE_REQUIRED')
    // Retail offers do not apply in wholesale mode.
    res = await quote({ customerId: party.id, items: [{ productId: vitc, unitCode: 'pack', qtyUnits: 1 }], offerIds: ['any-offer'] })
    expect(res.status).toBe(409)
    expect(res.body.error.code).toBe('WHOLESALE_OFFERS_NOT_APPLICABLE')
    res = await quote({ customerId: party.id, items: [{ productId: vitc, unitCode: 'pack', qtyUnits: 1 }], billDiscountPaise: 100 })
    expect(res.status).toBe(409)
    expect(res.body.error.code).toBe('WHOLESALE_BILL_DISCOUNT_NOT_ALLOWED')
    res = await quote({ customerId: party.id, items: [{ productId: vitc, unitCode: 'pack', qtyUnits: 1, unitPricePaise: 3000 }] })
    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('WHOLESALE_RATE_INPUT_NOT_SUPPORTED')
    // Explicit lots are not accepted for paid/free lines (FEFO only).
    const lotA = lotIdByBatch(h, 'VC-A')
    res = await quote({ customerId: party.id, items: [{ productId: vitc, unitCode: 'pack', qtyUnits: 1, lots: [{ lotId: lotA, qtyBase: 10 }] }] })
    expect(res.status).toBe(409)
    expect(res.body.error.code).toBe('WHOLESALE_EXPLICIT_LOTS_NOT_SUPPORTED')
    // Free units are never added silently: an explicit scheme is required, and free must equal the multiple.
    res = await quote({ customerId: party.id, items: [{ productId: vitc, unitCode: 'pack', qtyUnits: 1, freeQtyUnits: 1 }] })
    expect(res.status).toBe(409)
    expect(res.body.error.code).toBe('TRADE_SCHEME_REQUIRED_FOR_FREE')
    res = await quote({ customerId: party.id, items: [{ productId: vitc, unitCode: 'pack', qtyUnits: 10 }] })
    expect(res.status).toBe(200)
    expect(res.body.wholesale.lines[0]).toMatchObject({ paidQtyUnits: 10, freeQtyUnits: 0, totalQtyBase: 100 })
    expect(res.body.wholesale.lines[0].scheme).toBeNull()
    // Scheme below minimum paid quantity / wrong free quantity / policy unconfigured.
    res = await quote({ customerId: party.id, items: [{ productId: vitc, unitCode: 'pack', qtyUnits: 5, tradeSchemeId: scheme.body.id }] })
    expect(res.status).toBe(409)
    expect(res.body.error.code).toBe('TRADE_SCHEME_NOT_ELIGIBLE')
    expect(res.body.error.details.reasons).toEqual(['scheme_min_paid_not_met'])
    res = await quote({ customerId: party.id, items: [{ productId: vitc, unitCode: 'pack', qtyUnits: 10, tradeSchemeId: scheme.body.id, freeQtyUnits: 2 }] })
    expect(res.status).toBe(409)
    expect(res.body.error.code).toBe('TRADE_SCHEME_FREE_MISMATCH')
    expect(res.body.error.details).toMatchObject({ expectedFreeQtyUnits: 1, requestedFreeQtyUnits: 2 })
    res = await quote({ customerId: party.id, items: [{ productId: vitc, unitCode: 'pack', qtyUnits: 10, tradeSchemeId: scheme.body.id }] })
    expect(res.status).toBe(409)
    expect(res.body.error.code).toBe('WHOLESALE_SCHEME_GST_POLICY_UNCONFIGURED')
    // Unknown/ambiguous sell unit → existing unit gate (unknown unit; never guess a pack).
    res = await quote({ customerId: party.id, items: [{ productId: vitc, unitCode: 'box', qtyUnits: 1 }] })
    expect(res.status).toBe(409)
    expect(res.body.error.code).toBe('UNKNOWN_UNIT')

    // (c) Manual override: permissioned (owner only) + traceable rationale; never above MRP.
    res = await quote({ customerId: party.id, items: [{ productId: vitc, unitCode: 'pack', qtyUnits: 1, manualRatePaise: 3000, overrideReason: 'Counter request' }] }, cashier)
    expect(res.status).toBe(403)
    expect(res.body.error.code).toBe('WHOLESALE_OVERRIDE_FORBIDDEN')
    res = await quote({ customerId: party.id, items: [{ productId: vitc, unitCode: 'pack', qtyUnits: 1, manualRatePaise: 3000 }] }, owner)
    expect(res.status).toBe(409)
    expect(res.body.error.code).toBe('WHOLESALE_OVERRIDE_REASON_REQUIRED')
    res = await quote({ customerId: party.id, items: [{ productId: vitc, unitCode: 'pack', qtyUnits: 1, manualRatePaise: 5000, overrideReason: 'Too high' }] }, owner)
    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('PRICE_ABOVE_MRP')
    res = await quote({ customerId: party.id, items: [{ productId: vitc, unitCode: 'pack', qtyUnits: 1, manualRatePaise: 0, overrideReason: 'zero' }] }, owner)
    expect(res.status).toBe(400)

    // Enable the synthetic policy + archive a scheme → archived scheme is explicitly ineligible.
    expect((await setPolicy('zero_value_free_supply')).status).toBe(200)
    const tempScheme = await createScheme({ code: 'TEMP1+1', name: 'Temp scheme', productId: vitc, applyUnitCode: 'pack', paidQtyUnits: 1, freeQtyUnits: 1 })
    await request(h.app).post(`/api/wholesale/schemes/${tempScheme.body.id}/archive`).set(authHeaders(owner)).send({})
    res = await quote({ customerId: party.id, items: [{ productId: vitc, unitCode: 'pack', qtyUnits: 10, tradeSchemeId: tempScheme.body.id }] })
    expect(res.status).toBe(409)
    expect(res.body.error.code).toBe('TRADE_SCHEME_NOT_ELIGIBLE')
    expect(res.body.error.details.reasons).toEqual(['scheme_archived'])
    res = await quote({ customerId: party.id, items: [{ productId: vitc, unitCode: 'pack', qtyUnits: 10, tradeSchemeId: 'no-such-scheme' }] })
    expect(res.status).toBe(409)
    expect(res.body.error.details.reasons).toEqual(['scheme_not_found'])

    // Everything above must have written nothing.
    expect(acctBefore()).toEqual(initial)

    // (d) Valid owner override posts with manual_override snapshots + audit, paying at the override rate.
    const overrideItems = [{ productId: vitc, unitCode: 'pack', qtyUnits: 1, manualRatePaise: 3000, overrideReason: 'Owner-approved counter negotiation' }]
    const overrideQuote = await quote({ customerId: party.id, items: overrideItems }, owner)
    expect(overrideQuote.status).toBe(200)
    expect(overrideQuote.body.wholesale.lines[0]).toMatchObject({ basis: 'manual_override', basisLabel: 'Manual override', unitPricePaise: 3000, ruleDiscountPaise: 0 })
    expect(overrideQuote.body.wholesale.lines[0].override).toMatchObject({ reason: 'Owner-approved counter negotiation' })
    expect(overrideQuote.body.wholesale.lines[0].why).toContain('manual override ₹30.00/pack')
    const overrideSale = await postSale({ idempotencyKey: 'stk01-override-sale', customerId: party.id, items: overrideItems, tenders: [{ mode: 'cash', amountPaise: 3000 }] }, owner)
    expect(overrideSale.status, JSON.stringify(overrideSale.body)).toBe(200)
    expect(overrideSale.body.sale).toMatchObject({ total_paise: 3000, sale_mode: 'wholesale' })
    expect(overrideSale.body.lines[0]).toMatchObject({ unit_price_paise: 3000, price_basis: 'manual_override', price_rule_code: 'COMPANY-PACK', price_rule_rate_paise: 3300, price_rule_discount_bp: 0, override_reason: 'Owner-approved counter negotiation' })
    expect(overrideSale.body.lines[0].override_by).toBeTruthy()
    const overrideAudit = h.db.prepare("SELECT * FROM audit_events WHERE action = 'wholesale.rate_overridden'").all() as Array<Record<string, any>>
    expect(overrideAudit).toHaveLength(1)
    expect(JSON.parse(overrideAudit[0].metadata_json)).toMatchObject({ invoiceNo: 'DEMO0001', productId: vitc, manualRatePaise: 3000, overrideReason: 'Owner-approved counter negotiation', basis: 'manual_override', ruleCode: 'COMPANY-PACK' })
    expect(stateQty(h, lotA, 'saleable')).toBe(140)

    // (e) Credit limit: credit tender above the customer's limit is refused; no sale/stock/ledger rows.
    const lowLimit = await createCustomer({ name: 'Synthetic Low Limit Party', phone: '9000000403', type: 'business', customerCategory: 'stockist', creditLimitPaise: 100 })
    expect(lowLimit.status).toBe(200)
    const lowQuote = await quote({ customerId: lowLimit.body.id, items: [{ productId: vitc, unitCode: 'pack', qtyUnits: 1 }] })
    expect(lowQuote.status).toBe(200)
    const beforeCredit = acctBefore()
    res = await postSale({ idempotencyKey: 'stk01-credit-over', customerId: lowLimit.body.id, items: [{ productId: vitc, unitCode: 'pack', qtyUnits: 1 }], tenders: [{ mode: 'credit', amountPaise: 3300 }] })
    expect(res.status).toBe(409)
    expect(res.body.error.code).toBe('CREDIT_LIMIT_EXCEEDED')
    expect(acctBefore()).toEqual(beforeCredit)

    // (f) Insufficient stock for FREE units blocks the whole posting; paid-only fits.
    const syrupRule = await createRule({ code: 'SYRUP-BOX', name: 'Syrup box PTR', basis: 'ptr', productId: syrup, rateUnitCode: 'box', ratePaise: 3700 })
    expect(syrupRule.status).toBe(200)
    const boxScheme = await createScheme({ code: 'BOX1+1', name: 'Syrup 1 box paid + 1 free', productId: syrup, applyUnitCode: 'box', paidQtyUnits: 1, freeQtyUnits: 1 })
    expect(boxScheme.status).toBe(200)
    const syrupLot = lotIdByBatch(h, 'SY-A')
    const beforeSyrup = acctBefore()
    res = await quote({ customerId: party.id, items: [{ productId: syrup, unitCode: 'box', qtyUnits: 2, tradeSchemeId: boxScheme.body.id, freeQtyUnits: 2 }] })
    expect(res.status).toBe(409)
    expect(['INSUFFICIENT_STOCK', 'STOCK_CONFLICT']).toContain(res.body.error.code)
    const paidOnlySyrup = await quote({ customerId: party.id, items: [{ productId: syrup, unitCode: 'box', qtyUnits: 2 }] })
    expect(paidOnlySyrup.status).toBe(200)
    res = await postSale({ idempotencyKey: 'stk01-free-short', customerId: party.id, items: [{ productId: syrup, unitCode: 'box', qtyUnits: 2, tradeSchemeId: boxScheme.body.id, freeQtyUnits: 2 }], tenders: [{ mode: 'cash', amountPaise: 7400 }] })
    expect(res.status).toBe(409)
    expect(['INSUFFICIENT_STOCK', 'STOCK_CONFLICT']).toContain(res.body.error.code)
    expect(stateQty(h, syrupLot, 'saleable')).toBe(24)
    expect(acctBefore()).toEqual(beforeSyrup)

    // (g) Blocked (quarantined) lot cannot be allocated; releasing it restores availability.
    const q = await request(h.app).post(`/api/inventory/lots/${lotA}/quarantine`).set(authHeaders(owner)).send({ qtyBase: 140, reason: 'STK-01 blocked-lot check' })
    expect(q.status, JSON.stringify(q.body)).toBe(200)
    res = await quote({ customerId: party.id, items: [{ productId: vitc, unitCode: 'pack', qtyUnits: 1 }] })
    expect(res.status).toBe(409)
    expect(['INSUFFICIENT_STOCK', 'STOCK_CONFLICT']).toContain(res.body.error.code)
    const rel = await request(h.app).post(`/api/inventory/lots/${lotA}/quarantine/release`).set(authHeaders(owner)).send({ qtyBase: 140, reason: 'STK-01 blocked-lot release' })
    expect(rel.status, JSON.stringify(rel.body)).toBe(200)
    res = await quote({ customerId: party.id, items: [{ productId: vitc, unitCode: 'pack', qtyUnits: 1 }] })
    expect(res.status).toBe(200)

    // (h) Tender mismatch rolls the whole wholesale posting back: no sale, no stock movement, no ledger.
    const beforeRollback = acctBefore()
    res = await postSale({ idempotencyKey: 'stk01-bad-tender', customerId: party.id, items: [{ productId: vitc, unitCode: 'pack', qtyUnits: 1 }], tenders: [{ mode: 'cash', amountPaise: 100 }] })
    expect(res.status).toBeGreaterThanOrEqual(400)
    expect(['TENDER_MISMATCH', 'TENDER_TOTAL_MISMATCH', 'TENDER_SUM_MISMATCH']).toContain(res.body.error.code)
    expect(acctBefore()).toEqual(beforeRollback)

    // Final invariants: only the valid override sale exists; state reconciles.
    expect(countRows(h, 'SELECT COUNT(*) FROM sales')).toBe(1)
    expect(countRows(h, "SELECT COUNT(*) FROM sales WHERE sale_mode = 'wholesale'")).toBe(1)
    expect(countRows(h, "SELECT COUNT(*) FROM stock_movements WHERE type = 'sale' AND source_id = (SELECT id FROM sales LIMIT 1)")).toBe(1)
    expect(stateQty(h, lotA, 'saleable')).toBe(140)
    expect(stateQty(h, syrupLot, 'saleable')).toBe(24)
  })
})

describe('STK-01 wholesale returns — partial paid and free returns, exact original snapshots, no double refund/stock', () => {
  it('refunds paid returns proportionally, refunds nothing for free returns (COGS/stock only), caps paid/free cumulatively and replays idempotently', async () => {
    const party = await stockist({ name: 'Synthetic Stockist Returns', phone: '9000000404' })
    const vitc = VITC()
    const lot = lotIdByBatch(h, 'VC-A')
    expect((await createRule({ code: 'RET-PARTY-VITC', name: 'Party VITC PTR', basis: 'party_price', customerId: party.id, productId: vitc, rateUnitCode: 'pack', ratePaise: 3300 })).status).toBe(200)
    const scheme = await createScheme({ code: 'PACK10+1', name: 'VITC 10 paid + 1 free (pack)', productId: vitc, applyUnitCode: 'pack', paidQtyUnits: 10, freeQtyUnits: 1 })
    expect(scheme.status).toBe(200)
    expect((await setPolicy('zero_value_free_supply', { reference: 'SYNTH-ACCT-RETURNS' })).status).toBe(200)

    const posted = await postSale({ idempotencyKey: 'stk01-returns-sale', customerId: party.id, items: [{ productId: vitc, unitCode: 'pack', qtyUnits: 10, tradeSchemeId: scheme.body.id, freeQtyUnits: 1 }], tenders: [{ mode: 'cash', amountPaise: 33000 }] })
    expect(posted.status, JSON.stringify(posted.body)).toBe(200)
    const sale = posted.body
    // 10 paid + 1 free pack: 110 base removed; paid value ₹330.00 incl. 12% GST (taxable 29464, CGST 1768, SGST 1768); COGS 231.
    expect(sale.sale).toMatchObject({ total_paise: 33000, gross_paise: 33000, taxable_paise: 29464, cgst_paise: 1768, sgst_paise: 1768, cogs_paise: 231 })
    expect(sale.lines[0]).toMatchObject({ qty_units: 10, qty_base: 110, paid_qty_units: 10, free_qty_units: 1, paid_qty_base: 100, free_qty_base: 10, line_total_paise: 33000 })
    const lineId = sale.lines[0].id as string
    const cashBefore = countRows(h, 'SELECT COUNT(*) FROM cash_movements')
    const ledgerBefore = countRows(h, 'SELECT COUNT(*) FROM ledger_entries WHERE party_type = ?', 'customer')
    expect(stateQty(h, lot, 'saleable')).toBe(40)

    const returns = (body: Record<string, unknown>, key: string) =>
      request(h.app).post(`/api/sales/${sale.sale.id}/returns`).set(authHeaders(cashier)).send({ idempotencyKey: key, reason: 'STK-01 synthetic paid/free return test', refundMode: 'cash', ...body })
    // ── Return 1: paid 2 packs (20 base) — refund proportional to the PAID value only; cash refund ──
    const r1 = await returns({ items: [{ saleLineId: lineId, qtyBase: 20, kind: 'paid' }] }, 'stk01-ret-paid-1')
    expect(r1.status, JSON.stringify(r1.body)).toBe(200)
    expect(r1.body.return).toMatchObject({ refund_mode: 'cash', refund_total_paise: 6601, taxable_reversed_paise: 5893, tax_reversed_paise: 708, cogs_reversed_paise: 42 })
    expect(r1.body.lines[0]).toMatchObject({ sale_line_id: lineId, qty_base: 20, return_kind: 'paid', taxable_reversed_paise: 5893, cgst_reversed_paise: 354, sgst_reversed_paise: 354, total_reversed_paise: 6601, cogs_reversed_paise: 42 })
    expect(r1.body.lines[0].lots).toHaveLength(1)
    expect(r1.body.lines[0].lots[0]).toMatchObject({ lot_id: lot, qty_base: 20, disposition: 'quarantined' })
    expect(countRows(h, "SELECT COUNT(*) FROM cash_movements WHERE reference_id = ? AND amount_paise = -6601", r1.body.return.id)).toBe(1)
    // Idempotent replay: same key → same return, no additional refund/stock/cash row.
    const replay1 = await returns({ items: [{ saleLineId: lineId, qtyBase: 20, kind: 'paid' }] }, 'stk01-ret-paid-1')
    expect(replay1.status).toBe(200)
    expect(replay1.body.return.id).toBe(r1.body.return.id)
    expect(countRows(h, 'SELECT COUNT(*) FROM sale_returns WHERE sale_id = ?', sale.sale.id)).toBe(1)
    expect(countRows(h, 'SELECT COUNT(*) FROM cash_movements WHERE reference_id = ?', r1.body.return.id)).toBe(1)

    // ── Return 2: remaining paid 8 packs (80 base) by CREDIT — exactly completes the paid refund (sum 33000) ──
    const r2 = await returns({ items: [{ saleLineId: lineId, qtyBase: 80, kind: 'paid' }], refundMode: 'credit' }, 'stk01-ret-paid-2')
    expect(r2.status, JSON.stringify(r2.body)).toBe(200)
    expect(r2.body.return).toMatchObject({ refund_mode: 'credit', refund_total_paise: 26399, taxable_reversed_paise: 23571, tax_reversed_paise: 2828, cogs_reversed_paise: 168 })
    expect(r2.body.lines[0]).toMatchObject({ return_kind: 'paid', qty_base: 80, total_reversed_paise: 26399, cogs_reversed_paise: 168 })
    // Paid refunds cumulatively equal exactly the paid line value; no cash movement for the credit refund.
    expect(6601 + 26399).toBe(33000)
    expect(countRows(h, 'SELECT COUNT(*) FROM cash_movements WHERE reference_id = ?', r2.body.return.id)).toBe(0)
    const creditReturnEntries = h.db.prepare("SELECT * FROM ledger_entries WHERE party_type = 'customer' AND party_id = ? AND doc_type = 'sale_return' AND doc_id = ?").all(party.id, r2.body.return.id) as Array<Record<string, any>>
    expect(creditReturnEntries).toHaveLength(1)
    expect(creditReturnEntries[0]).toMatchObject({ amount_paise: -26399, doc_no: r2.body.return.return_no })
    // Paid cap reached: one more paid base unit is refused.
    const paidOver = await returns({ items: [{ saleLineId: lineId, qtyBase: 1, kind: 'paid' }] }, 'stk01-ret-paid-over')
    expect(paidOver.status).toBe(409)
    expect(paidOver.body.error.code).toBe('RETURN_QTY_EXCEEDED')
    expect(paidOver.body.error.details).toMatchObject({ kind: 'paid', soldPaidQtyBase: 100, soldFreeQtyBase: 10, alreadyReturnedQtyBase: 100, remainingQtyBase: 0 })

    // ── Return 3: 1 free pack (10 base) — refunds NOTHING, reverses only the original lot COGS (21) and quarantines stock ──
    const cashBeforeFree = countRows(h, 'SELECT COUNT(*) FROM cash_movements')
    const ledgerBeforeFree = countRows(h, "SELECT COUNT(*) FROM ledger_entries WHERE doc_type = 'sale_return'")
    const r3 = await returns({ items: [{ saleLineId: lineId, qtyBase: 10, kind: 'free' }], refundMode: 'credit' }, 'stk01-ret-free-1')
    expect(r3.status, JSON.stringify(r3.body)).toBe(200)
    expect(r3.body.return).toMatchObject({ refund_mode: 'credit', refund_total_paise: 0, taxable_reversed_paise: 0, tax_reversed_paise: 0, cogs_reversed_paise: 21 })
    expect(r3.body.lines[0]).toMatchObject({ return_kind: 'free', qty_base: 10, taxable_reversed_paise: 0, total_reversed_paise: 0, cogs_reversed_paise: 21 })
    expect(r3.body.lines[0].lots[0]).toMatchObject({ lot_id: lot, qty_base: 10, sale_line_lot_id: sale.lines[0].lots[0].id, disposition: 'quarantined' })
    expect(countRows(h, 'SELECT COUNT(*) FROM cash_movements')).toBe(cashBeforeFree) // no cash refund for free units
    expect(countRows(h, "SELECT COUNT(*) FROM ledger_entries WHERE doc_type = 'sale_return'")).toBe(ledgerBeforeFree) // no zero refund ledger entry
    // Free-unit return cap reached; another free return is refused (no duplicate stock/COGS).
    const freeOver = await returns({ items: [{ saleLineId: lineId, qtyBase: 1, kind: 'free' }] }, 'stk01-ret-free-over')
    expect(freeOver.status).toBe(409)
    expect(freeOver.body.error.code).toBe('RETURN_QTY_EXCEEDED')
    expect(freeOver.body.error.details).toMatchObject({ kind: 'free', soldPaidQtyBase: 100, soldFreeQtyBase: 10, alreadyReturnedQtyBase: 10, remainingQtyBase: 0 })

    // ── Reconcile all returns: paid value exact, COGS exact, stock quarantined, no double count ──
    const allReturns = h.db.prepare('SELECT * FROM sale_returns WHERE sale_id = ? ORDER BY rowid').all(sale.sale.id) as Array<Record<string, any>>
    expect(allReturns).toHaveLength(3)
    const allLines = h.db.prepare('SELECT * FROM sale_return_lines WHERE sale_id = ? ORDER BY rowid').all(sale.sale.id) as Array<Record<string, any>>
    expect(allLines.map((l) => [l.return_kind, l.qty_base, l.total_reversed_paise, l.cogs_reversed_paise])).toEqual([
      ['paid', 20, 6601, 42],
      ['paid', 80, 26399, 168],
      ['free', 10, 0, 21],
    ])
    const paidTotal = allLines.filter((l) => l.return_kind === 'paid').reduce((s, l) => s + Number(l.total_reversed_paise), 0)
    const cogsTotal = allLines.reduce((s, l) => s + Number(l.cogs_reversed_paise), 0)
    expect(paidTotal).toBe(33000) // exactly what was charged for the paid units
    expect(cogsTotal).toBe(231) // exactly the original line COGS (paid + free)
    expect(allReturns.reduce((s, r) => s + Number(r.refund_total_paise), 0)).toBe(33000)
    expect(stateQty(h, lot, 'saleable')).toBe(40) // nothing returned to saleable automatically
    expect(stateQty(h, lot, 'quarantined')).toBe(110) // paid 100 + free 10 quarantined via original invoice lot
    expect(countRows(h, 'SELECT COALESCE(SUM(qty_base), 0) AS q FROM sale_return_lots WHERE sale_id = ?', sale.sale.id)).toBe(110)
    // Returns are listed/detailed with their kind snapshots; free return disclosed as zero refund.
    const detail = await request(h.app).get(`/api/returns/${r3.body.return.id}`).set(authHeaders(accountant))
    expect(detail.status).toBe(200)
    expect(detail.body.return.refund_total_paise).toBe(0)
    expect(detail.body.lines[0]).toMatchObject({ return_kind: 'free', total_reversed_paise: 0, cogs_reversed_paise: 21 })

    // Retail lines still reject a free-kind return (paid/free kinds apply only to wholesale invoices).
    const retail = await request(h.app).post('/api/sales').set(authHeaders(cashier)).send({ idempotencyKey: 'stk01-retail-sale', customerId: party.id, items: [{ productId: vitc, unitCode: 'pack', qtyUnits: 1 }], tenders: [{ mode: 'cash', amountPaise: 4200 }] })
    expect(retail.status, JSON.stringify(retail.body)).toBe(200)
    expect(retail.body.sale.sale_mode).toBe('retail')
    const retailFree = await request(h.app).post(`/api/sales/${retail.body.sale.id}/returns`).set(authHeaders(cashier)).send({ idempotencyKey: 'stk01-retail-free', reason: 'invalid free kind', refundMode: 'cash', items: [{ saleLineId: retail.body.lines[0].id, qtyBase: 1, kind: 'free' }] })
    expect(retailFree.status).toBe(400)
    expect(retailFree.body.error.code).toBe('RETURN_KIND_NOT_APPLICABLE')

    // ── DB/contract guards for return_kind (architect item 5) ──
    expect(h.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'sale_return_lines_free_kind_guard'").get()).toBeTruthy()
    const anyReturnLine = h.db.prepare('SELECT id FROM sale_return_lines ORDER BY rowid LIMIT 1').get() as { id: string }
    // CHECK constraint: only 'paid' | 'free' are accepted for return_kind (no arbitrary kind).
    expect(() => h.db.prepare("UPDATE sale_return_lines SET return_kind = 'bogus' WHERE id = ?").run(anyReturnLine.id)).toThrow(/CHECK constraint failed/)
    // The free-kind guard trigger body explicitly restricts free returns to wholesale invoices.
    const guardSql = (h.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'sale_return_lines_free_kind_guard'").get() as { sql: string }).sql
    expect(guardSql).toContain("NEW.return_kind = 'free'")
    expect(guardSql).toContain("IS NOT 'wholesale'")
    // Audit event records the kind per returned line + paid refund total + free base under one return.
    const freeAuditRow = h.db.prepare("SELECT after_json FROM audit_events WHERE action = 'sale.returned' AND entity_id = ?").get(r3.body.return.id) as { after_json: string }
    const freeAudit = JSON.parse(freeAuditRow.after_json)
    expect(freeAudit.lines).toEqual([expect.objectContaining({ saleLineId: lineId, kind: 'free', qtyBase: 10, totalReversedPaise: 0, cogsReversedPaise: 21 })])
    expect(freeAudit).toMatchObject({ paidRefundTotalPaise: 0, freeQtyBase: 10 })
    const paidAuditRow = h.db.prepare("SELECT after_json FROM audit_events WHERE action = 'sale.returned' AND entity_id = ?").get(r1.body.return.id) as { after_json: string }
    expect(JSON.parse(paidAuditRow.after_json).lines).toEqual([expect.objectContaining({ saleLineId: lineId, kind: 'paid', qtyBase: 20, totalReversedPaise: 6601, cogsReversedPaise: 42 })])
  })
})

describe('STK-01 wholesale — H1/Rx uses total physical (paid+free) base; free-only return needs no open shift/customer', () => {
  it('a paid+free H1 wholesale line consumes the total physical base from the verified prescription and writes one H1 register row', async () => {
    const h1 = productBySku(h, 'DEMO-COLD-H1').id
    const party = await stockist({ name: 'Synthetic Stockist H1', phone: '9000000405' })
    // Company-level PTR (pack) applies to H1; an approved 1 paid + 1 free H1 pack scheme.
    expect((await createRule({ code: 'H1-PTR', name: 'H1 PTR (pack)', basis: 'ptr', company: COMPANY, rateUnitCode: 'pack', ratePaise: 4000 })).status).toBe(200)
    const scheme = await createScheme({ code: 'H1-1+1', name: 'H1 1 paid + 1 free pack', productId: h1, applyUnitCode: 'pack', paidQtyUnits: 1, freeQtyUnits: 1 })
    expect(scheme.status).toBe(200)
    expect((await setPolicy('zero_value_free_supply')).status).toBe(200)
    // Prescription authorises exactly the total physical base: 1 paid pack + 1 free pack = 20 tablets.
    const rx = await createRx({ productId: h1, authorizedQtyBase: 20, reference: 'RX-STK01-H1-PAIDFREE' })
    const items = [{ productId: h1, unitCode: 'pack', qtyUnits: 1, tradeSchemeId: scheme.body.id, freeQtyUnits: 1 }]
    const quoted = await quote({ customerId: party.id, prescriptionId: rx.rxId, items })
    expect(quoted.status, JSON.stringify(quoted.body)).toBe(200)
    expect(quoted.body.rx.ok).toBe(true)
    expect(quoted.body.wholesale.lines[0]).toMatchObject({ paidQtyUnits: 1, freeQtyUnits: 1, paidQtyBase: 10, freeQtyBase: 10, totalQtyBase: 20 })
    expect(quoted.body.totals.totalPaise).toBe(4000) // paid value only
    const posted = await postSale({ idempotencyKey: 'stk01-h1-paidfree', customerId: party.id, prescriptionId: rx.rxId, items, tenders: [{ mode: 'cash', amountPaise: 4000 }] })
    expect(posted.status, JSON.stringify(posted.body)).toBe(200)
    // Rx gate consumed the TOTAL physical base (paid + free) — not just the paid units.
    expect(posted.body.lines[0]).toMatchObject({ qty_units: 1, free_qty_units: 1, paid_qty_base: 10, free_qty_base: 10, qty_base: 20, prescription_line_id: rx.lineId, unit_price_paise: 4000 })
    expect(posted.body.sale).toMatchObject({ total_paise: 4000, prescription_id: rx.rxId, sale_mode: 'wholesale' })
    expect(countRows(h, 'SELECT COUNT(*) FROM h1_register WHERE sale_id = ?', posted.body.sale.id)).toBe(1)
    const rxLine = h.db.prepare('SELECT fulfilled_qty_base FROM prescription_lines WHERE id = ?').get(rx.lineId) as { fulfilled_qty_base: number }
    expect(Number(rxLine.fulfilled_qty_base)).toBe(20)
    // One H1 pack paid + one free pack physically removed from the H1 lot (50 → 30 base).
    expect(stateQty(h, lotIdByBatch(h, 'CC-H1-A'), 'saleable')).toBe(30)
    // A second order for the same Rx is refused (authorised 20 already fully consumed by paid+free).
    const again = await quote({ customerId: party.id, prescriptionId: rx.rxId, items })
    expect(again.status).toBe(200)
    expect(again.body.rx.ok).toBe(false)
    expect(again.body.rx.error.code).toBe('RX_QUANTITY_EXCEEDED')
  })

  it('a free-only wholesale cash return succeeds with no open shift and no customer (refund ₹0, no cash/ledger row); paid or mixed cash returns still need a shift', async () => {
    // Walk-in wholesale sale (no saved customer): company-level PTR + approved 10+1 pack scheme.
    expect((await createRule({ code: 'WALKIN-PTR', name: 'Walk-in PTR (company pack)', basis: 'ptr', company: COMPANY, rateUnitCode: 'pack', ratePaise: 3300 })).status).toBe(200)
    const scheme = await createScheme({ code: 'WALKIN10+1', name: 'Walk-in 10 paid + 1 free pack', productId: VITC(), applyUnitCode: 'pack', paidQtyUnits: 10, freeQtyUnits: 1 })
    expect(scheme.status).toBe(200)
    expect((await setPolicy('zero_value_free_supply')).status).toBe(200)
    const vitc = VITC()
    const lot = lotIdByBatch(h, 'VC-A')
    const posted = await postSale({ idempotencyKey: 'stk01-noshift-sale', items: [{ productId: vitc, unitCode: 'pack', qtyUnits: 10, tradeSchemeId: scheme.body.id, freeQtyUnits: 1 }], tenders: [{ mode: 'cash', amountPaise: 33000 }] })
    expect(posted.status, JSON.stringify(posted.body)).toBe(200)
    expect(posted.body.sale.customer_id).toBeNull()
    const lineId = posted.body.lines[0].id as string
    const cashBefore = countRows(h, 'SELECT COUNT(*) FROM cash_movements')
    const ledgerBefore = countRows(h, 'SELECT COUNT(*) FROM ledger_entries')
    // Close the only open shift: paid cash refunds must now fail, but a ₹0 free-only return must still work.
    const seedShiftId = (h.db.prepare("SELECT id FROM shifts WHERE status = 'open' ORDER BY rowid LIMIT 1").get() as { id: string }).id
    h.db.prepare("UPDATE shifts SET status = 'closed', closed_at = ? WHERE id = ?").run('2026-12-22T09:20:00.000Z', seedShiftId)

    const returns = (body: Record<string, unknown>, key: string) =>
      request(h.app).post(`/api/sales/${posted.body.sale.id}/returns`).set(authHeaders(cashier)).send({ idempotencyKey: key, reason: 'STK-01 free-only no-shift check', refundMode: 'cash', ...body })

    // Paid cash return without an open shift → still refused before any write.
    const paidNoShift = await returns({ items: [{ saleLineId: lineId, qtyBase: 10, kind: 'paid' }] }, 'stk01-noshift-paid')
    expect(paidNoShift.status).toBe(409)
    expect(paidNoShift.body.error.code).toBe('NO_OPEN_SHIFT')
    // Mixed paid+free cash return (refund > 0) also needs a shift.
    const mixedNoShift = await returns({ items: [{ saleLineId: lineId, qtyBase: 10, kind: 'paid' }, { saleLineId: lineId, qtyBase: 10, kind: 'free' }] }, 'stk01-noshift-mixed')
    expect(mixedNoShift.status).toBe(409)
    expect(mixedNoShift.body.error.code).toBe('NO_OPEN_SHIFT')
    expect(countRows(h, 'SELECT COUNT(*) FROM sale_returns')).toBe(0)
    expect(countRows(h, 'SELECT COUNT(*) FROM cash_movements')).toBe(cashBefore)

    // Free-only cash return: refund ₹0, no shift/customer needed, no cash movement; COGS reversed & stock quarantined.
    const freeOnly = await returns({ items: [{ saleLineId: lineId, qtyBase: 10, kind: 'free' }] }, 'stk01-noshift-free')
    expect(freeOnly.status, JSON.stringify(freeOnly.body)).toBe(200)
    expect(freeOnly.body.return).toMatchObject({ refund_mode: 'cash', refund_total_paise: 0, taxable_reversed_paise: 0, tax_reversed_paise: 0, cogs_reversed_paise: 21 })
    expect(freeOnly.body.lines[0]).toMatchObject({ return_kind: 'free', qty_base: 10, total_reversed_paise: 0, cogs_reversed_paise: 21 })
    expect(countRows(h, 'SELECT COUNT(*) FROM cash_movements')).toBe(cashBefore) // no zero cash movement written
    expect(countRows(h, 'SELECT COUNT(*) FROM ledger_entries')).toBe(ledgerBefore) // no zero ledger row (and no customer)
    expect(stateQty(h, lot, 'saleable')).toBe(40)
    expect(stateQty(h, lot, 'quarantined')).toBe(10)
    // A second free return beyond the cap is refused; paid units remain returnable only with a shift/credit.
    const freeOver = await returns({ items: [{ saleLineId: lineId, qtyBase: 1, kind: 'free' }] }, 'stk01-noshift-free-over')
    expect(freeOver.status).toBe(409)
    expect(freeOver.body.error.code).toBe('RETURN_QTY_EXCEEDED')
    // Free-only with refundMode credit on a walk-in also works (no customer needed; no ledger row written).
    // (Paid credit on a walk-in is still refused; existing retail tests cover CUSTOMER_REQUIRED.)
  })
})
