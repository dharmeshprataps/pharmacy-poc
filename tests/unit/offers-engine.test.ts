import { describe, expect, it } from 'vitest'
import { evaluateOffers, type DiscountOfferRow, type OfferCustomerInput, type OfferLineInput } from '../../src/server/services/offers'

/** Pure POS-11 offer-engine tests: deterministic eligibility, priority/exclusivity, stacking, caps. Synthetic only. */

function offer(over: Partial<DiscountOfferRow> & { id: string; code: string }): DiscountOfferRow {
  return {
    store_id: 'store-1',
    name: `Offer ${over.code}`,
    kind: 'customer_discount',
    description: null,
    customer_id: null,
    customer_type: null,
    customer_category: null,
    product_id: null,
    product_category: null,
    unit_code: null,
    min_qty_units: 0,
    discount_bp: 0,
    flat_per_unit_paise: 0,
    max_discount_paise: null,
    priority: 0,
    stackable: 1,
    valid_from: '2026-12-01',
    valid_to: '2026-12-31',
    status: 'active',
    created_by: 'user-owner',
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
    ...over,
  }
}

const BIZ = '2026-12-22'

function line(over: Partial<OfferLineInput> & { index: number }): OfferLineInput {
  return {
    productId: 'p-vitc',
    productName: 'Demo Vitamin C',
    category: 'Wellness',
    schedule: 'otc',
    requiresPrescription: false,
    unitCode: 'pack',
    qtyUnits: 2,
    qtyBase: 20,
    grossPaise: 8400,
    manualDiscountPaise: 0,
    ...over,
  }
}

const senior: OfferCustomerInput = { id: 'c-senior', type: 'individual', category: 'senior_citizen' }
const retail: OfferCustomerInput = { id: 'c-retail', type: 'individual', category: 'retail' }

describe('POS-11 offer engine — eligibility and explanations', () => {
  it('applies a customer-category + product-category + min-qty rule only to eligible rows and explains why', () => {
    const seniorWellness = offer({ id: 'o-senior', code: 'SENIOR20', name: 'Senior Wellness 20%', customer_category: 'senior_citizen', product_category: 'Wellness', min_qty_units: 2, discount_bp: 2000, priority: 5 })
    const lines = [
      line({ index: 0, productId: 'p-vitc', qtyUnits: 2, grossPaise: 8400 }),
      line({ index: 1, productId: 'p-para', productName: 'Demo Para 500', category: 'Analgesic', qtyUnits: 1, qtyBase: 10, grossPaise: 3000 }),
    ]
    const evaln = evaluateOffers({ businessDate: BIZ, customer: senior, lines, offers: [seniorWellness] })
    expect(evaln.mode).toBe('auto')
    expect(evaln.totalOfferDiscountPaise).toBe(1680) // 20% of 8400, Wellness row only
    expect(evaln.lineDiscounts).toEqual([1680, 0])
    expect(evaln.applied).toHaveLength(1)
    expect(evaln.applied[0]).toMatchObject({ code: 'SENIOR20', kind: 'customer_discount', discountPaise: 1680, exclusive: false })
    expect(evaln.applied[0].lines).toEqual([
      expect.objectContaining({ lineIndex: 0, productId: 'p-vitc', discountPaise: 1680, reason: expect.stringContaining('Senior Wellness 20%') }),
    ])
    expect(evaln.applied[0].why).toContain('customer category “senior_citizen”')
    expect(evaln.applied[0].why).toContain('product category “Wellness”')
    expect(evaln.applied[0].why).toContain('min 2 sale units')
    expect(evaln.available[0]).toMatchObject({ code: 'SENIOR20', eligibleLineIndexes: [0], applied: true, potentialDiscountPaise: 1680 })
  })

  it('does not alter price for an expired, not-yet-valid, wrong-customer, wrong-category, wrong-unit or too-small cart', () => {
    const expired = offer({ id: 'o-exp', code: 'EXPIRED', discount_bp: 1000, valid_from: '2026-11-01', valid_to: '2026-11-30' })
    const future = offer({ id: 'o-fut', code: 'FUTURE', discount_bp: 1000, valid_from: '2027-01-01', valid_to: '2027-01-31' })
    const otherCustomer = offer({ id: 'o-cust', code: 'OTHER', customer_id: 'c-someone-else', discount_bp: 1000 })
    const wrongCategory = offer({ id: 'o-cat', code: 'WRONGCAT', customer_category: 'institution', discount_bp: 1000 })
    const wrongUnit = offer({ id: 'o-unit', code: 'WRONGUNIT', unit_code: 'tablet', discount_bp: 1000 })
    const minQty = offer({ id: 'o-qty', code: 'MIN3', min_qty_units: 3, discount_bp: 1000 })
    const archived = offer({ id: 'o-arch', code: 'ARCHIVED', discount_bp: 1000, status: 'archived' })
    const lines = [line({ index: 0 })]
    const evaln = evaluateOffers({ businessDate: BIZ, customer: senior, lines, offers: [expired, future, otherCustomer, wrongCategory, wrongUnit, minQty, archived] })
    expect(evaln.applied).toEqual([])
    expect(evaln.totalOfferDiscountPaise).toBe(0)
    expect(evaln.lineDiscounts).toEqual([0])
    expect(evaln.available).toEqual([])

    // Explicit selection of an ineligible offer is reported with the reasons (the sale layer turns this into 409).
    const selected = evaluateOffers({ businessDate: BIZ, customer: senior, lines, offers: [expired, otherCustomer, wrongCategory, wrongUnit, minQty, archived, future], offerIds: ['o-exp', 'o-cust', 'o-cat', 'o-unit', 'o-qty', 'o-arch', 'o-fut', 'missing'] })
    expect(selected.mode).toBe('selected')
    expect(selected.applied).toEqual([])
    expect(selected.hasIneligibleSelection).toBe(true)
    const byId = Object.fromEntries(selected.rejected.map((r) => [r.offerId, r]))
    expect(byId['o-exp'].reasons).toContain('offer_expired')
    expect(byId['o-fut'].reasons).toContain('offer_not_yet_valid')
    expect(byId['o-cust'].reasons).toContain('customer_mismatch')
    expect(byId['o-cat'].reasons).toContain('customer_category_mismatch')
    expect(byId['o-unit'].reasons).toContain('unit_mismatch')
    expect(byId['o-qty'].reasons).toContain('min_qty_not_met')
    expect(byId['o-arch'].reasons).toContain('offer_archived')
    expect(byId['missing'].reasons).toContain('offer_not_found')
    expect(byId['missing'].code).toBeNull()
  })

  it('customer rules need a saved customer; walk-in callers only get generic offers', () => {
    const walkin: OfferCustomerInput = { id: null, type: null, category: null }
    const categoryRule = offer({ id: 'o-cat', code: 'SENIOR', customer_category: 'senior_citizen', discount_bp: 1000 })
    const typeRule = offer({ id: 'o-type', code: 'BUSINESS', customer_type: 'business', discount_bp: 500 })
    const generic = offer({ id: 'o-gen', code: 'ALL5', discount_bp: 500 })
    const lines = [line({ index: 0 })]
    const evaln = evaluateOffers({ businessDate: BIZ, customer: walkin, lines, offers: [categoryRule, typeRule, generic] })
    expect(evaln.applied.map((a) => a.code)).toEqual(['ALL5'])
    expect(evaln.totalOfferDiscountPaise).toBe(420)
    // An explicit category offer for a walk-in is refused (needs a saved customer profile).
    const rejected = evaluateOffers({ businessDate: BIZ, customer: walkin, lines, offers: [categoryRule], offerIds: ['o-cat'] })
    expect(rejected.hasIneligibleSelection).toBe(true)
    expect(rejected.rejected[0].reasons).toContain('customer_required')
  })

  it('non-drug promotions never discount prescription-only/scheduled lines', () => {
    const promo = offer({ id: 'o-promo', code: 'WELLNESS5', kind: 'non_drug_promotion', product_category: 'Wellness', discount_bp: 500 })
    const broadPromo = offer({ id: 'o-broad', code: 'ALLOTC5', kind: 'non_drug_promotion', discount_bp: 500 })
    const lines = [
      line({ index: 0 }),
      line({ index: 1, productId: 'p-h1', productName: 'Demo ColdCare', category: 'Respiratory', schedule: 'h1', requiresPrescription: true, qtyUnits: 1, qtyBase: 10, grossPaise: 6500 }),
      line({ index: 2, productId: 'p-azith', productName: 'Demo Azith 250', category: 'Antibiotic', schedule: 'h', requiresPrescription: true, qtyUnits: 1, qtyBase: 6, grossPaise: 9000 }),
    ]
    const evaln = evaluateOffers({ businessDate: BIZ, customer: senior, lines, offers: [promo, broadPromo] })
    // Stackable offer amounts are each computed on the line gross (not compounded), then capped
    // by the remaining discountable amount: 5% of 8400 = 420 + 5% of 8400 = 420 → 840.
    expect(evaln.lineDiscounts[0]).toBe(840)
    expect(evaln.lineDiscounts[1]).toBe(0)
    expect(evaln.lineDiscounts[2]).toBe(0)
    expect(evaln.applied.find((a) => a.code === 'WELLNESS5')?.lines.map((l) => l.lineIndex)).toEqual([0])
    // A cart with only Rx lines gets nothing, and explicitly selecting the promo is refused as not_non_drug.
    const rxOnly = evaluateOffers({ businessDate: BIZ, customer: senior, lines: [lines[1]], offers: [broadPromo], offerIds: ['o-broad'] })
    expect(rxOnly.applied).toEqual([])
    expect(rxOnly.rejected[0].reasons).toContain('not_non_drug')
  })
})

describe('POS-11 offer engine — overlap determinism (priority, exclusivity, stacking, caps)', () => {
  it('an eligible exclusive offer wins over stackable offers; the highest-priority exclusive wins', () => {
    const stackA = offer({ id: 'o-a', code: 'A5', discount_bp: 500, priority: 1, stackable: 1 })
    const stackB = offer({ id: 'o-b', code: 'B500', flat_per_unit_paise: 500, priority: 2, stackable: 1 })
    const exclLow = offer({ id: 'o-c', code: 'C15', discount_bp: 1500, priority: 10, stackable: 0 })
    const exclHigh = offer({ id: 'o-d', code: 'D10', discount_bp: 1000, priority: 20, stackable: 0 })
    const lines = [line({ index: 0 })] // gross 8400, qty 2

    // Exclusive candidates present: only the best exclusive (priority) applies, no stacking.
    const withExclusive = evaluateOffers({ businessDate: BIZ, customer: senior, lines, offers: [stackA, stackB, exclLow, exclHigh] })
    expect(withExclusive.applied.map((a) => a.code)).toEqual(['D10'])
    expect(withExclusive.applied[0].exclusive).toBe(true)
    expect(withExclusive.totalOfferDiscountPaise).toBe(840)
    expect(withExclusive.lineDiscounts).toEqual([840])

    // No exclusive candidates: all stackable offers combine (priority DESC → code ASC), each capped by remaining.
    const stacked = evaluateOffers({ businessDate: BIZ, customer: senior, lines, offers: [stackA, stackB] })
    // Each stackable discount is computed on the gross and then capped by the remaining amount:
    // B500 = ₹5 × 2 = 1000; A5 = 5% of 8400 = 420 → total 1420 (not compounded).
    expect(stacked.applied.map((a) => [a.code, a.discountPaise])).toEqual([['B500', 1000], ['A5', 420]])
    expect(stacked.totalOfferDiscountPaise).toBe(1420)
    expect(stacked.lineDiscounts).toEqual([1420])
  })

  it('tie-breaks equal-priority exclusives by the larger computed discount, then code ascending', () => {
    const e1 = offer({ id: 'o-1', code: 'X10', discount_bp: 1000, priority: 5, stackable: 0 })
    const e2 = offer({ id: 'o-2', code: 'Y15', discount_bp: 1500, priority: 5, stackable: 0 })
    const lines = [line({ index: 0 })]
    expect(evaluateOffers({ businessDate: BIZ, customer: senior, lines, offers: [e1, e2] }).applied.map((a) => a.code)).toEqual(['Y15'])
    const e3 = offer({ id: 'o-3', code: 'A10', discount_bp: 1000, priority: 5, stackable: 0 })
    expect(evaluateOffers({ businessDate: BIZ, customer: senior, lines, offers: [e1, e3] }).applied.map((a) => a.code)).toEqual(['A10'])
  })

  it('applies the per-line cap and never discounts more than the line gross minus the manual discount', () => {
    const capped = offer({ id: 'o-cap', code: 'CAP50', discount_bp: 5000, max_discount_paise: 1000 })
    const lines = [line({ index: 0 })]
    const evaln = evaluateOffers({ businessDate: BIZ, customer: senior, lines, offers: [capped] })
    expect(evaln.totalOfferDiscountPaise).toBe(1000) // 50% of 8400 = 4200, capped at 1000
    // Manual discount already consumes most of the line: the offer can only use the remainder.
    const withManual = evaluateOffers({ businessDate: BIZ, customer: senior, lines: [line({ index: 0, manualDiscountPaise: 8000 })], offers: [capped] })
    expect(withManual.totalOfferDiscountPaise).toBe(400)
    expect(withManual.lineDiscounts).toEqual([400]) // gross 8400 − manual 8000 = 400 available
    // 100% stackables stop at the gross amount.
    const p1 = offer({ id: 'o-p1', code: 'P100A', discount_bp: 10000, priority: 9, stackable: 1 })
    const p2 = offer({ id: 'o-p2', code: 'P100B', discount_bp: 10000, priority: 8, stackable: 1 })
    const full = evaluateOffers({ businessDate: BIZ, customer: senior, lines, offers: [p1, p2] })
    expect(full.totalOfferDiscountPaise).toBe(8400)
    expect(full.lineDiscounts).toEqual([8400])
  })

  it('explicit selection restricts candidates to the chosen offers; an empty selection applies none', () => {
    const a = offer({ id: 'o-a', code: 'A5', discount_bp: 500, priority: 1 })
    const b = offer({ id: 'o-b', code: 'B10', discount_bp: 1000, priority: 2 })
    const lines = [line({ index: 0 })]
    const both = evaluateOffers({ businessDate: BIZ, customer: senior, lines, offers: [a, b] })
    expect(both.applied.map((x) => x.code)).toEqual(['B10', 'A5']) // 840 + 420 = 1260
    expect(both.totalOfferDiscountPaise).toBe(840 + 420)
    const onlyA = evaluateOffers({ businessDate: BIZ, customer: senior, lines, offers: [a, b], offerIds: ['o-a'] })
    expect(onlyA.mode).toBe('selected')
    expect(onlyA.applied.map((x) => x.code)).toEqual(['A5'])
    expect(onlyA.totalOfferDiscountPaise).toBe(420)
    const none = evaluateOffers({ businessDate: BIZ, customer: senior, lines, offers: [a, b], offerIds: [] })
    expect(none.mode).toBe('selected')
    expect(none.applied).toEqual([])
    expect(none.totalOfferDiscountPaise).toBe(0)
    // All eligible offers remain visible (as tick-box candidates) even when none is selected.
    expect(none.available.map((x) => x.code)).toEqual(['B10', 'A5'])
    expect(none.available.every((x) => !x.applied)).toBe(true)
    expect(none.hasIneligibleSelection).toBe(false)
  })

  it('explicit selection resolves exclusive vs stackable and exclusive vs exclusive by priority — suppressed eligible offers are not rejected', () => {
    const stack = offer({ id: 'o-s', code: 'S5', discount_bp: 500, priority: 1, stackable: 1 })
    const excl = offer({ id: 'o-x', code: 'X15', discount_bp: 1500, priority: 10, stackable: 0 })
    const exclLow = offer({ id: 'o-l', code: 'L20', discount_bp: 2000, priority: 5, stackable: 0 })
    const expired = offer({ id: 'o-e', code: 'EX', discount_bp: 1000, priority: 50, valid_from: '2026-11-01', valid_to: '2026-11-30' })
    const lines = [line({ index: 0 })] // gross 8400

    // Explicitly selecting an eligible exclusive + an eligible stackable → exclusive wins alone,
    // the stackable is eligible-but-suppressed (available, applied:false) and is NOT rejected.
    const both = evaluateOffers({ businessDate: BIZ, customer: senior, lines, offers: [stack, excl], offerIds: ['o-s', 'o-x'] })
    expect(both.mode).toBe('selected')
    expect(both.applied.map((a) => [a.code, a.discountPaise])).toEqual([['X15', 1260]])
    expect(both.totalOfferDiscountPaise).toBe(1260)
    expect(both.rejected).toEqual([])
    expect(both.hasIneligibleSelection).toBe(false)
    expect(both.available.map((a) => [a.code, a.applied])).toEqual([['X15', true], ['S5', false]])

    // Two explicitly selected exclusives → the higher priority wins even though the lower-priority
    // one would give a bigger discount; the loser is eligible-but-suppressed, not rejected.
    const twoExclusives = evaluateOffers({ businessDate: BIZ, customer: senior, lines, offers: [excl, exclLow], offerIds: ['o-x', 'o-l'] })
    expect(twoExclusives.applied.map((a) => [a.code, a.discountPaise])).toEqual([['X15', 1260]])
    expect(twoExclusives.rejected).toEqual([])
    expect(twoExclusives.hasIneligibleSelection).toBe(false)
    expect(twoExclusives.available.map((a) => [a.code, a.applied])).toEqual([['X15', true], ['L20', false]])

    // A genuinely ineligible selection alongside eligible ones still reports ONLY the ineligible offer.
    const mixed = evaluateOffers({ businessDate: BIZ, customer: senior, lines, offers: [stack, excl, expired], offerIds: ['o-s', 'o-x', 'o-e'] })
    expect(mixed.applied.map((a) => a.code)).toEqual(['X15'])
    expect(mixed.hasIneligibleSelection).toBe(true)
    expect(mixed.rejected.map((r) => [r.offerId, r.reasons])).toEqual([['o-e', ['offer_expired']]])
    // An eligible offer with zero effective discount on every eligible line is a zero-effect selection.
    const manual = evaluateOffers({ businessDate: BIZ, customer: senior, lines: [line({ index: 0, manualDiscountPaise: 8400 })], offers: [stack], offerIds: ['o-s'] })
    expect(manual.applied).toEqual([])
    expect(manual.hasIneligibleSelection).toBe(true)
    expect(manual.rejected[0].reasons).toEqual(['discount_amount_zero'])
  })

  it('is order-independent (deterministic across offer input permutations)', () => {
    const offers = [
      offer({ id: 'o-a', code: 'A5', discount_bp: 500, priority: 1 }),
      offer({ id: 'o-b', code: 'B500', flat_per_unit_paise: 500, priority: 2 }),
      offer({ id: 'o-c', code: 'C15', discount_bp: 1500, priority: 10, stackable: 0 }),
    ]
    const lines = [line({ index: 0 }), line({ index: 1, productId: 'p-para', productName: 'Demo Para 500', category: 'Analgesic', qtyUnits: 1, qtyBase: 10, grossPaise: 3000 })]
    const a = evaluateOffers({ businessDate: BIZ, customer: senior, lines, offers })
    const b = evaluateOffers({ businessDate: BIZ, customer: senior, lines, offers: [...offers].reverse() })
    expect(b.applied.map((x) => [x.code, x.discountPaise])).toEqual(a.applied.map((x) => [x.code, x.discountPaise]))
    expect(b.lineDiscounts).toEqual(a.lineDiscounts)
  })
})
