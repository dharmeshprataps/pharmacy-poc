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
