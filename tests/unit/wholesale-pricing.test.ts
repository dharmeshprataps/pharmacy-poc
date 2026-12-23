import { describe, expect, it } from 'vitest'
import {
  computeSchemeFreeUnits,
  convertRateToUnit,
  effectiveState,
  isZeroValueFreeSupply,
  resolveWholesaleRule,
  ruleDiscountPaise,
  schemeGstPolicyGate,
  sortEligibleSchemes,
  wholesaleRuleMismatch,
  wholesaleSchemeScopeMismatch,
  type WholesaleCustomerContext,
  type WholesaleProductContext,
  type WholesaleRuleLike,
  type WholesaleSchemeLike,
} from '../../src/server/services/wholesale-pricing'

const BIZ = '2026-12-22'
const customer: WholesaleCustomerContext = { id: 'cust-stockist', customerCategory: 'stockist' }
const otherCustomer: WholesaleCustomerContext = { id: 'cust-other', customerCategory: 'retail' }
const product: WholesaleProductContext = { id: 'prod-vitc', category: 'Wellness', company: 'Demo Pharma' }

function rule(over: Partial<WholesaleRuleLike> = {}): WholesaleRuleLike {
  return {
    id: 'r-1',
    code: 'R1',
    name: 'Rule 1',
    basis: 'ptr',
    customerId: null,
    customerCategory: null,
    productId: null,
    productCategory: null,
    company: null,
    ratePaise: 4000,
    rateUnitCode: 'pack',
    discountBp: 0,
    priority: 100,
    effectiveFrom: '2026-12-01',
    effectiveTo: '2026-12-31',
    status: 'active',
    ...over,
  }
}

function scheme(over: Partial<WholesaleSchemeLike> = {}): WholesaleSchemeLike {
  return {
    id: 's-1',
    code: 'S1',
    name: 'Scheme 1',
    customerId: null,
    customerCategory: null,
    productId: null,
    productCategory: null,
    company: null,
    applyUnitCode: 'pack',
    paidQtyUnits: 10,
    freeQtyUnits: 1,
    priority: 100,
    effectiveFrom: '2026-12-01',
    effectiveTo: '2026-12-31',
    status: 'active',
    ...over,
  }
}

function ctx(c = customer, p = product) {
  return { businessDate: BIZ, customer: c, product: p }
}

describe('STK-01 wholesale pricing engine — effective dating and precedence', () => {
  it('computes effective states from the store business date (inclusive window, archived wins)', () => {
    expect(effectiveState({ status: 'active', effectiveFrom: '2026-12-22', effectiveTo: '2026-12-22' }, BIZ)).toBe('active') // both bounds inclusive
    expect(effectiveState({ status: 'active', effectiveFrom: '2026-12-23', effectiveTo: null }, BIZ)).toBe('scheduled')
    expect(effectiveState({ status: 'active', effectiveFrom: '2026-12-01', effectiveTo: '2026-12-21' }, BIZ)).toBe('expired')
    expect(effectiveState({ status: 'archived', effectiveFrom: '2026-12-01', effectiveTo: '2026-12-31' }, BIZ)).toBe('archived')
    expect(effectiveState({ status: 'archived', effectiveFrom: '2027-01-01', effectiveTo: null }, BIZ)).toBe('archived') // archived beats scheduled
  })

  it('resolves precedence party-specific > product-specific > category > company > store default', () => {
    const storeDefault = rule({ id: 'r-default', code: 'DEFAULT', ratePaise: 3900 })
    const company = rule({ id: 'r-company', code: 'COMPANY', company: 'Demo Pharma', ratePaise: 3800 })
    const category = rule({ id: 'r-cat', code: 'CATEGORY', productCategory: 'Wellness', ratePaise: 3700 })
    const productRule = rule({ id: 'r-prod', code: 'PRODUCT', productId: 'prod-vitc', ratePaise: 3600 })
    const partyCategory = rule({ id: 'r-pcat', code: 'PARTYCAT', customerCategory: 'stockist', productId: 'prod-vitc', ratePaise: 3500 })
    const party = rule({ id: 'r-party', code: 'PARTY', customerId: 'cust-stockist', productId: 'prod-vitc', ratePaise: 3400 })
    const all = [storeDefault, company, category, productRule, partyCategory, party]
    expect(resolveWholesaleRule(all, ctx())?.code).toBe('PARTY')
    // Remove the party-specific tiers one by one; the next precedence tier wins.
    expect(resolveWholesaleRule([storeDefault, company, category, productRule, partyCategory], ctx())?.code).toBe('PARTYCAT')
    expect(resolveWholesaleRule([storeDefault, company, category, productRule], ctx())?.code).toBe('PRODUCT')
    expect(resolveWholesaleRule([storeDefault, company, category], ctx())?.code).toBe('CATEGORY')
    expect(resolveWholesaleRule([storeDefault, company], ctx())?.code).toBe('COMPANY')
    expect(resolveWholesaleRule([storeDefault], ctx())?.code).toBe('DEFAULT')
    // A party-specific default (customer id, no product selector) still beats a non-party product rule.
    const partyDefault = rule({ id: 'r-pd', code: 'PARTY-DEFAULT', customerId: 'cust-stockist', ratePaise: 3300 })
    expect(resolveWholesaleRule([partyDefault, productRule], ctx())?.code).toBe('PARTY-DEFAULT')
    // Unrelated party is isolated: its party-specific rules never match this customer.
    const otherParty = rule({ id: 'r-other', code: 'OTHER-PARTY', customerId: 'cust-other', ratePaise: 100 })
    expect(resolveWholesaleRule([otherParty, productRule], ctx())?.code).toBe('PRODUCT')
    expect(wholesaleRuleMismatch(otherParty, ctx())).toBe('customer_mismatch')
    expect(wholesaleRuleMismatch(rule({ customerCategory: 'retail' }), ctx())).toBe('customer_category_mismatch')
  })

  it('breaks ties deterministically: priority DESC, effectiveFrom DESC, code ASC (not insertion order)', () => {
    const low = rule({ id: 'r-low', code: 'A-LOW', priority: 10, ratePaise: 3000 })
    const high = rule({ id: 'r-high', code: 'Z-HIGH', priority: 20, ratePaise: 3100 })
    const samePriorityOld = rule({ id: 'r-old', code: 'M-OLD', priority: 20, effectiveFrom: '2026-11-01', ratePaise: 3200 })
    const samePriorityNewB = rule({ id: 'r-new-b', code: 'B-NEW', priority: 20, effectiveFrom: '2026-12-15', ratePaise: 3300 })
    const samePriorityNewA = rule({ id: 'r-new-a', code: 'A-NEW', priority: 20, effectiveFrom: '2026-12-15', ratePaise: 3400 })
    expect(resolveWholesaleRule([low, high, samePriorityOld, samePriorityNewB, samePriorityNewA], ctx())?.code).toBe('A-NEW')
    expect(resolveWholesaleRule([low, high, samePriorityOld, samePriorityNewB], ctx())?.code).toBe('B-NEW')
    expect(resolveWholesaleRule([low, high, samePriorityOld], ctx())?.code).toBe('Z-HIGH')
    // expiry and mismatch reasons
    expect(wholesaleRuleMismatch(rule({ effectiveTo: '2026-12-21' }), ctx())).toBe('rule_expired')
    expect(wholesaleRuleMismatch(rule({ effectiveFrom: '2026-12-23' }), ctx())).toBe('rule_not_yet_valid')
    expect(wholesaleRuleMismatch(rule({ status: 'archived' }), ctx())).toBe('rule_archived')
    expect(wholesaleRuleMismatch(rule({ company: 'Another Co' }), ctx())).toBe('company_mismatch')
    expect(resolveWholesaleRule([rule({ status: 'archived' })], ctx())).toBeNull() // never fall back to MRP
  })
})

describe('STK-01 wholesale pricing engine — exact rate/discount arithmetic', () => {
  it('converts a per-rate-unit rate to the line sale unit exactly (pack → box/case) with roundHalfUp', () => {
    // PTR ₹300.00 per pack (10 base) → one box/case of 12 packs (120 base) = ₹3,600.00
    expect(convertRateToUnit(30000, 10, 120)).toBe(360000)
    // PTR ₹299.99 per pack (10) → box (120) = ₹3,599.88 exactly
    expect(convertRateToUnit(29999, 10, 120)).toBe(359988)
    // Rate per pack 10 → three packs (30) keeps exact value; loose base unit (1) = ₹30.00
    expect(convertRateToUnit(30000, 10, 30)).toBe(90000)
    expect(convertRateToUnit(30000, 10, 1)).toBe(3000)
    // Half-up on non-divisible conversion: ₹1.00 per 6 base, line unit 10 base → roundHalfUp(1000/6)=167
    expect(convertRateToUnit(100, 6, 10)).toBe(167)
    // Invalid rates/factors produce 0 (caller blocks as invalid rate; never a silent fallback)
    expect(convertRateToUnit(0, 10, 120)).toBe(0)
    expect(convertRateToUnit(-5, 10, 120)).toBe(0)
    expect(convertRateToUnit(30000, 0, 120)).toBe(0)
    // Round-trip: per-base derived price × factor never loses more than the half-up remainder
    expect(convertRateToUnit(convertRateToUnit(30000, 10, 1), 1, 120)).toBe(360000)
  })

  it('computes authorized rule trade-discount on the paid gross with half-up rounding and caps at gross', () => {
    expect(ruleDiscountPaise(8400, 500)).toBe(420) // 5% of ₹84.00
    expect(ruleDiscountPaise(100, 500)).toBe(5)
    expect(ruleDiscountPaise(10, 500)).toBe(1) // 5% of 10 paise = 0.5 → roundHalfUp = 1
    expect(ruleDiscountPaise(1, 500)).toBe(0) // 5% of 1 paise = 0.05 → 0
    expect(ruleDiscountPaise(100, 10000)).toBe(100) // never exceeds gross
    expect(ruleDiscountPaise(100, 0)).toBe(0)
    expect(ruleDiscountPaise(0, 500)).toBe(0)
  })
})

describe('STK-01 wholesale paid/free trade schemes — whole multiples and exact unit conversion', () => {
  it('grants free units only in whole scheme multiples (e.g. 10 paid + 1 free)', () => {
    const base = { lineUnitFactor: 10, schemeUnitFactor: 10, schemePaidQtyUnits: 10, schemeFreeQtyUnits: 1 }
    expect(computeSchemeFreeUnits({ ...base, paidQtyUnits: 10 })).toMatchObject({ eligible: true, multiples: 1, freeSchemeUnits: 1, freeQtyUnits: 1 })
    expect(computeSchemeFreeUnits({ ...base, paidQtyUnits: 25 })).toMatchObject({ eligible: true, multiples: 2, freeSchemeUnits: 2, freeQtyUnits: 2 })
    expect(computeSchemeFreeUnits({ ...base, paidQtyUnits: 9 })).toMatchObject({ eligible: false, reason: 'scheme_min_paid_not_met' })
    expect(computeSchemeFreeUnits({ ...base, paidQtyUnits: 19 })).toMatchObject({ eligible: true, multiples: 1, freeQtyUnits: 1 }) // remainder is not rounded up
    // Scheme 1 paid + 1 free: 3 paid → 3 free; 0/negative qty never happens (validated earlier) but is blocked safely.
    expect(computeSchemeFreeUnits({ lineUnitFactor: 10, schemeUnitFactor: 10, schemePaidQtyUnits: 1, schemeFreeQtyUnits: 1, paidQtyUnits: 3 })).toMatchObject({ eligible: true, freeQtyUnits: 3 })
    expect(computeSchemeFreeUnits({ lineUnitFactor: 10, schemeUnitFactor: 10, schemePaidQtyUnits: 1, schemeFreeQtyUnits: 1, paidQtyUnits: 0 })).toMatchObject({ eligible: false })
  })

  it('converts free scheme units to the line sale unit exactly (pack scheme on a box/case line)', () => {
    // Pack scheme 10+1 on a box line (box = 12 packs = 120 base, pack = 10 base):
    // 10 boxes paid = 120 packs paid → 12 free packs = 120 base = 1 free box exactly.
    expect(
      computeSchemeFreeUnits({ paidQtyUnits: 10, lineUnitFactor: 120, schemeUnitFactor: 10, schemePaidQtyUnits: 10, schemeFreeQtyUnits: 1 }),
    ).toMatchObject({ eligible: true, paidSchemeUnits: 120, multiples: 12, freeSchemeUnits: 12, freeQtyUnits: 1 })
    // 1 box paid = 10 packs paid → 1 free pack = 10 base, which is NOT a whole sale unit (box=120) → ineligible, never rounded.
    expect(
      computeSchemeFreeUnits({ paidQtyUnits: 1, lineUnitFactor: 120, schemeUnitFactor: 10, schemePaidQtyUnits: 10, schemeFreeQtyUnits: 1 }),
    ).toMatchObject({ eligible: false, reason: 'scheme_unit_conversion_not_integral' })
    // Box scheme 1 paid + 1 free on a pack line: 12 packs paid = 1 box paid → 1 free box = 12 packs → 12 free packs exactly.
    expect(
      computeSchemeFreeUnits({ paidQtyUnits: 12, lineUnitFactor: 10, schemeUnitFactor: 120, schemePaidQtyUnits: 1, schemeFreeQtyUnits: 1 }),
    ).toMatchObject({ eligible: true, paidSchemeUnits: 1, multiples: 1, freeSchemeUnits: 1, freeQtyUnits: 12 })
    // A pack line cannot satisfy a box scheme partially (6 packs ≠ whole box) → ineligible.
    expect(
      computeSchemeFreeUnits({ paidQtyUnits: 6, lineUnitFactor: 10, schemeUnitFactor: 120, schemePaidQtyUnits: 1, schemeFreeQtyUnits: 1 }),
    ).toMatchObject({ eligible: false, reason: 'scheme_unit_conversion_not_integral' })
    // Loose-base line with a pack scheme: 20 tablets = 2 packs → scheme 10 paid+1 free needs 100 tablets → below minimum.
    expect(
      computeSchemeFreeUnits({ paidQtyUnits: 20, lineUnitFactor: 1, schemeUnitFactor: 10, schemePaidQtyUnits: 10, schemeFreeQtyUnits: 1 }),
    ).toMatchObject({ eligible: false, reason: 'scheme_min_paid_not_met' })
    // 100 tablets = 10 packs → 1 free pack = 10 tablets exactly.
    expect(
      computeSchemeFreeUnits({ paidQtyUnits: 100, lineUnitFactor: 1, schemeUnitFactor: 10, schemePaidQtyUnits: 10, schemeFreeQtyUnits: 1 }),
    ).toMatchObject({ eligible: true, freeSchemeUnits: 1, freeQtyUnits: 10 })
  })

  it('reports scheme scope/effective mismatches and never auto-applies a scheme', () => {
    expect(wholesaleSchemeScopeMismatch(scheme(), ctx())).toBeNull()
    expect(wholesaleSchemeScopeMismatch(scheme({ status: 'archived' }), ctx())).toBe('scheme_archived')
    expect(wholesaleSchemeScopeMismatch(scheme({ effectiveTo: '2026-12-21' }), ctx())).toBe('scheme_expired')
    expect(wholesaleSchemeScopeMismatch(scheme({ effectiveFrom: '2026-12-23' }), ctx())).toBe('scheme_not_yet_valid')
    expect(wholesaleSchemeScopeMismatch(scheme({ customerId: 'cust-other' }), ctx())).toBe('scheme_customer_mismatch')
    expect(wholesaleSchemeScopeMismatch(scheme({ customerCategory: 'retail' }), ctx())).toBe('scheme_customer_category_mismatch')
    expect(wholesaleSchemeScopeMismatch(scheme({ productId: 'prod-other' }), ctx())).toBe('scheme_product_mismatch')
    expect(wholesaleSchemeScopeMismatch(scheme({ productCategory: 'Analgesic' }), ctx())).toBe('scheme_product_category_mismatch')
    expect(wholesaleSchemeScopeMismatch(scheme({ company: 'Other Co' }), ctx())).toBe('scheme_company_mismatch')
    expect(wholesaleSchemeScopeMismatch(scheme({ customerId: 'cust-stockist' }), ctx(otherCustomer))).toBe('scheme_customer_mismatch') // unrelated party isolation
    // Eligible schemes are ordered deterministically (party-specific first, then priority, effectiveFrom, code).
    const productWide = scheme({ id: 's-prod', code: 'Z-PROD', productId: 'prod-vitc', priority: 100 })
    const party = scheme({ id: 's-party', code: 'PARTY', customerId: 'cust-stockist', productId: 'prod-vitc', priority: 1 })
    const archived = scheme({ id: 's-arch', code: 'ARCH', productId: 'prod-vitc', status: 'archived' })
    expect(sortEligibleSchemes([productWide, archived, party], ctx()).map((s) => s.code)).toEqual(['PARTY', 'Z-PROD'])
  })
})

describe('STK-01 wholesale pricing engine — scheme GST policy gate (synthetic, explicit, no inferred tax rule)', () => {
  it('blocks free units while unconfigured, allows the supported synthetic policy, and rejects unsupported values', () => {
    // Paid-only wholesale lines never need the free-unit policy.
    expect(schemeGstPolicyGate(null, false)).toEqual({ allowed: true })
    // Default/unconfigured → actionable block for any free units.
    const unconfigured = schemeGstPolicyGate(null, true)
    expect(unconfigured).toMatchObject({ allowed: false, code: 'WHOLESALE_SCHEME_GST_POLICY_UNCONFIGURED', reason: 'scheme_policy_unconfigured' })
    expect(unconfigured.allowed === false && unconfigured.message).toContain('Wholesale pricing')
    // Only the explicit supported zero-value free supply policy unlocks free units (synthetic; no compliance claim).
    expect(schemeGstPolicyGate('zero_value_free_supply', true)).toEqual({ allowed: true })
    expect(isZeroValueFreeSupply('zero_value_free_supply')).toBe(true)
    expect(isZeroValueFreeSupply(null)).toBe(false)
    // Any other or unknown policy value remains blocked (explicit unsupported state).
    expect(schemeGstPolicyGate('credit_note_somehow', true)).toMatchObject({ allowed: false, code: 'WHOLESALE_SCHEME_GST_POLICY_UNSUPPORTED' })
    expect(schemeGstPolicyGate('', true)).toMatchObject({ allowed: false, code: 'WHOLESALE_SCHEME_GST_POLICY_UNCONFIGURED' })
  })
})
