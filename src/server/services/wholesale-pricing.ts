/**
 * STK-01 — pure wholesale pricing and paid/free trade-scheme arithmetic.
 *
 * No database or HTTP access here: callers resolve product/unit/customer rows and
 * pass plain values in. All money is integer paise and rounding uses the shared
 * roundHalfUp helper. This module is the single source of truth for:
 *
 *  - effective-dated wholesale rule state (active / scheduled / expired / archived);
 *  - deterministic rule precedence: party-specific (customer id > customer category)
 *    beats non-party rules; within the same party tier a product-specific rule beats a
 *    product-category rule, which beats a company (manufacturer) rule, which beats a
 *    store-default rule. Ties: priority DESC, effectiveFrom DESC, code ASC, id ASC.
 *  - exact conversion of a per-rate-unit price (e.g. PTR per pack) to the line's sale
 *    unit (e.g. box/case of 12 packs) with roundHalfUp — never float maths and never a
 *    silent MRP fallback: no matching rule → WHOLESALE_RATE_UNRESOLVED.
 *  - explicit trade-scheme eligibility (paid qty + separate free qty). A scheme is
 *    opt-in only: the caller passes a scheme id; free quantity is never added silently.
 *    Free units are whole multiples of the scheme (e.g. 10 paid + 1 free → 2 free for 20
 *    paid) converted exactly using the shared pack factors; a non-integral conversion or
 *    below-minimum paid qty makes the scheme ineligible.
 *  - the scheme GST valuation / credit-note policy gate: the store policy is explicit and
 *    defaults to unconfigured. No tax rule is inferred. Posting free units is blocked with
 *    WHOLESALE_SCHEME_GST_POLICY_UNCONFIGURED until an owner records the supported
 *    synthetic policy reference. The only supported policy is `zero_value_free_supply`:
 *    free units carry zero taxable value/payable and are included in physical stock/COGS.
 *  - retail/wholesale separation: a wholesale line never receives POS-11 retail offers;
 *    the caller enforces `saleMode: 'wholesale'` and skips offer evaluation for it.
 */
import { roundHalfUp } from '../../shared/money'

export type WholesaleBasis = 'ptr' | 'wholesale_rate' | 'party_price'
export const WHOLESALE_BASIS_LABELS: Record<WholesaleBasis, string> = {
  ptr: 'PTR',
  wholesale_rate: 'Wholesale rate',
  party_price: 'Party price',
}

/** The only synthetic policy the application can apply to free units. No tax advice is implied. */
export const SUPPORTED_SCHEME_GST_POLICIES = ['zero_value_free_supply'] as const
export type SchemeGstPolicy = (typeof SUPPORTED_SCHEME_GST_POLICIES)[number]
export const SCHEME_GST_POLICY_LABEL = 'Zero-value free supply (synthetic policy; free units carry no taxable value)'

export type WholesaleRuleState = 'active' | 'scheduled' | 'expired' | 'archived'

export interface WholesaleRuleLike {
  id: string
  code: string
  name: string
  basis: WholesaleBasis
  customerId: string | null
  customerCategory: string | null
  productId: string | null
  productCategory: string | null
  company: string | null
  ratePaise: number
  rateUnitCode: string
  discountBp: number
  priority: number
  effectiveFrom: string
  effectiveTo: string | null
  status: 'active' | 'archived'
}

export interface WholesaleSchemeLike {
  id: string
  code: string
  name: string
  customerId: string | null
  customerCategory: string | null
  productId: string | null
  productCategory: string | null
  company: string | null
  applyUnitCode: string
  paidQtyUnits: number
  freeQtyUnits: number
  priority: number
  effectiveFrom: string
  effectiveTo: string | null
  status: 'active' | 'archived'
}

export interface WholesaleCustomerContext {
  /** Saved customer id, or null for a walk-in (party-scoped rules then simply do not match). */
  id: string | null
  /** Normalized customer category (e.g. institution) or null. */
  customerCategory: string | null
}

export interface WholesaleProductContext {
  id: string
  category: string | null
  /** products.manufacturer — the "company" dimension. */
  company: string | null
}

/** Machine-readable reasons surfaced in quote/eligibility messages and tests. */
export type WholesaleIneligibleReason =
  | 'rule_archived'
  | 'rule_not_yet_valid'
  | 'rule_expired'
  | 'customer_mismatch'
  | 'customer_category_mismatch'
  | 'product_mismatch'
  | 'product_category_mismatch'
  | 'company_mismatch'
  | 'unit_unavailable'
  | 'rate_invalid'
  | 'rate_above_mrp'
  | 'scheme_archived'
  | 'scheme_not_yet_valid'
  | 'scheme_expired'
  | 'scheme_customer_mismatch'
  | 'scheme_customer_category_mismatch'
  | 'scheme_product_mismatch'
  | 'scheme_product_category_mismatch'
  | 'scheme_company_mismatch'
  | 'scheme_unit_unavailable'
  | 'scheme_min_paid_not_met'
  | 'scheme_unit_conversion_not_integral'
  | 'scheme_policy_unconfigured'
  | 'scheme_policy_unsupported'
  | 'scheme_not_found'

export const WHOLESALE_REASON_LABELS: Record<WholesaleIneligibleReason, string> = {
  rule_archived: 'rule is archived',
  rule_not_yet_valid: 'rule is not yet effective',
  rule_expired: 'rule has expired',
  customer_mismatch: 'rule is for a different customer',
  customer_category_mismatch: 'rule is for a different customer category',
  product_mismatch: 'rule is for a different product',
  product_category_mismatch: 'rule is for a different product category',
  company_mismatch: 'rule is for a different company',
  unit_unavailable: 'rule rate unit is not available for this product',
  rate_invalid: 'rule has an invalid rate',
  rate_above_mrp: 'rate is above the unit MRP',
  scheme_archived: 'scheme is archived',
  scheme_not_yet_valid: 'scheme is not yet effective',
  scheme_expired: 'scheme has expired',
  scheme_customer_mismatch: 'scheme is for a different customer',
  scheme_customer_category_mismatch: 'scheme is for a different customer category',
  scheme_product_mismatch: 'scheme is for a different product',
  scheme_product_category_mismatch: 'scheme is for a different product category',
  scheme_company_mismatch: 'scheme is for a different company',
  scheme_unit_unavailable: 'scheme apply unit is not available for this product',
  scheme_min_paid_not_met: 'paid quantity is below the scheme minimum',
  scheme_unit_conversion_not_integral: 'scheme units do not convert exactly to this sale unit',
  scheme_policy_unconfigured: 'scheme GST policy is not configured',
  scheme_policy_unsupported: 'scheme GST policy is not supported',
  scheme_not_found: 'scheme was not found',
}

export function normalizeScopeText(value: string | null | undefined): string | null {
  const v = (value ?? '').trim().toLowerCase()
  return v || null
}

/** Compute the visible state of a rule/scheme for a business date. */
export function effectiveState(
  row: { status: 'active' | 'archived'; effectiveFrom: string; effectiveTo: string | null },
  businessDate: string,
): WholesaleRuleState {
  if (row.status === 'archived') return 'archived'
  if (businessDate < row.effectiveFrom) return 'scheduled'
  if (row.effectiveTo && businessDate > row.effectiveTo) return 'expired'
  return 'active'
}

function partyMatch(
  scope: { customerId: string | null; customerCategory: string | null },
  customer: WholesaleCustomerContext,
): { matched: boolean; tier: number; reason?: WholesaleIneligibleReason } {
  if (scope.customerId) {
    const ok = Boolean(customer.id) && customer.id === scope.customerId
    return ok ? { matched: true, tier: 3 } : { matched: false, tier: 0, reason: 'customer_mismatch' }
  }
  if (scope.customerCategory) {
    const ok = Boolean(customer.customerCategory) && normalizeScopeText(customer.customerCategory) === normalizeScopeText(scope.customerCategory)
    return ok ? { matched: true, tier: 2 } : { matched: false, tier: 0, reason: 'customer_category_mismatch' }
  }
  return { matched: true, tier: 1 }
}

function productMatch(
  scope: { productId: string | null; productCategory: string | null; company: string | null },
  product: WholesaleProductContext,
): { matched: boolean; tier: number; reason?: WholesaleIneligibleReason } {
  if (scope.productId) {
    const ok = product.id === scope.productId
    return ok ? { matched: true, tier: 4 } : { matched: false, tier: 0, reason: 'product_mismatch' }
  }
  if (scope.productCategory) {
    const ok = normalizeScopeText(product.category) === normalizeScopeText(scope.productCategory)
    return ok ? { matched: true, tier: 3 } : { matched: false, tier: 0, reason: 'product_category_mismatch' }
  }
  if (scope.company) {
    const ok = Boolean(product.company) && normalizeScopeText(product.company) === normalizeScopeText(scope.company)
    return ok ? { matched: true, tier: 2 } : { matched: false, tier: 0, reason: 'company_mismatch' }
  }
  return { matched: true, tier: 1 }
}

/** Why a rule does not match (first failing dimension), or null when it matches for this scope/date. */
export function wholesaleRuleMismatch(
  rule: Pick<WholesaleRuleLike, 'status' | 'effectiveFrom' | 'effectiveTo' | 'customerId' | 'customerCategory' | 'productId' | 'productCategory' | 'company'>,
  ctx: { businessDate: string; customer: WholesaleCustomerContext; product: WholesaleProductContext },
): WholesaleIneligibleReason | null {
  const state = effectiveState(rule, ctx.businessDate)
  if (state === 'archived') return 'rule_archived'
  if (state === 'scheduled') return 'rule_not_yet_valid'
  if (state === 'expired') return 'rule_expired'
  const p = partyMatch(rule, ctx.customer)
  if (!p.matched) return p.reason ?? 'customer_mismatch'
  const q = productMatch(rule, ctx.product)
  if (!q.matched) return q.reason ?? 'product_mismatch'
  return null
}

/**
 * Deterministic precedence score: party tier dominates (3 customer id / 2 customer
 * category / 1 no party selector), then product tier (4 product / 3 category /
 * 2 company / 1 store default). party-specific default (3,1) beats product-specific
 * non-party (1,4) — "party-specific > company/category > product default".
 */
export function wholesaleRuleScore(
  rule: Pick<WholesaleRuleLike, 'customerId' | 'customerCategory' | 'productId' | 'productCategory' | 'company'>,
  ctx: { customer: WholesaleCustomerContext; product: WholesaleProductContext },
): number {
  const p = partyMatch(rule, ctx.customer)
  const q = productMatch(rule, ctx.product)
  return p.tier * 10 + q.tier
}

/**
 * Pick the winning rule: eligible (effective + scope match) rules only; then
 * score DESC, priority DESC, effectiveFrom DESC, code ASC, id ASC.
 * Returns null when nothing matches (caller must block with WHOLESALE_RATE_UNRESOLVED;
 * there is deliberately no MRP fallback in wholesale mode).
 */
export function resolveWholesaleRule<T extends WholesaleRuleLike>(
  rules: T[],
  ctx: { businessDate: string; customer: WholesaleCustomerContext; product: WholesaleProductContext },
): T | null {
  const eligible = rules.filter((r) => wholesaleRuleMismatch(r, ctx) === null)
  if (eligible.length === 0) return null
  eligible.sort((a, b) => {
    const diff = wholesaleRuleScore(b, ctx) - wholesaleRuleScore(a, ctx)
    if (diff !== 0) return diff
    if (b.priority !== a.priority) return b.priority - a.priority
    if (b.effectiveFrom !== a.effectiveFrom) return b.effectiveFrom < a.effectiveFrom ? -1 : 1
    if (a.code !== b.code) return a.code < b.code ? -1 : 1
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  })
  return eligible[0]
}

/**
 * Convert a rule's rate (per `rateUnitFactor` base units) to the price for one line
 * sale unit (`lineUnitFactor` base units). Example: PTR ₹300 per pack (factor 10) →
 * box of 12 packs (factor 120) = roundHalfUp(30000 × 120, 10) = ₹3600.00. Exact
 * integer arithmetic; a non-positive or non-integral result is invalid.
 */
export function convertRateToUnit(ratePaise: number, rateUnitFactor: number, lineUnitFactor: number): number {
  if (!Number.isInteger(ratePaise) || ratePaise <= 0) return 0
  if (!Number.isInteger(rateUnitFactor) || rateUnitFactor <= 0) return 0
  if (!Number.isInteger(lineUnitFactor) || lineUnitFactor <= 0) return 0
  return roundHalfUp(ratePaise * lineUnitFactor, rateUnitFactor)
}

/** Authorized trade discount from the rule: percent of the paid-unit gross, roundHalfUp. */
export function ruleDiscountPaise(paidGrossPaise: number, discountBp: number): number {
  if (!Number.isInteger(paidGrossPaise) || paidGrossPaise <= 0) return 0
  if (!Number.isInteger(discountBp) || discountBp <= 0) return 0
  const capped = Math.min(discountBp, 10000)
  return Math.min(paidGrossPaise, roundHalfUp(paidGrossPaise * capped, 10000))
}

export type SchemeEligibilityResult =
  | { eligible: true }
  | { eligible: false; reason: WholesaleIneligibleReason }

/** Scope + effective-date eligibility of a trade scheme (before quantity/unit conversion). */
export function wholesaleSchemeScopeMismatch(
  scheme: WholesaleSchemeLike,
  ctx: { businessDate: string; customer: WholesaleCustomerContext; product: WholesaleProductContext },
): WholesaleIneligibleReason | null {
  const state = effectiveState(scheme, ctx.businessDate)
  if (state === 'archived') return 'scheme_archived'
  if (state === 'scheduled') return 'scheme_not_yet_valid'
  if (state === 'expired') return 'scheme_expired'
  const p = partyMatch(scheme, ctx.customer)
  if (!p.matched) return p.reason === 'customer_mismatch' ? 'scheme_customer_mismatch' : 'scheme_customer_category_mismatch'
  const q = productMatch(scheme, ctx.product)
  if (!q.matched) {
    if (q.reason === 'product_mismatch') return 'scheme_product_mismatch'
    if (q.reason === 'product_category_mismatch') return 'scheme_product_category_mismatch'
    return 'scheme_company_mismatch'
  }
  return null
}

export interface SchemeFreeUnitsResult {
  eligible: boolean
  reason?: WholesaleIneligibleReason
  /** Paid quantity expressed in scheme units. */
  paidSchemeUnits: number
  /** Number of whole paid/free groups earned. */
  multiples: number
  freeSchemeUnits: number
  /** Free quantity expressed in the line's sale unit (only when eligible). */
  freeQtyUnits: number
}

/**
 * Paid/free arithmetic for one line. The scheme's `applyUnitCode` has factor
 * `schemeUnitFactor`; the line sells `lineUnitFactor`. Both conversions must be exact
 * integers (whole multiples of the scheme; whole sale units of free goods); otherwise
 * the scheme is not eligible for that line — free goods are never rounded or silently
 * added. Example: scheme 10 paid + 1 free packs (factor 10), line sells 20 packs → 2 free packs.
 */
export function computeSchemeFreeUnits(input: {
  paidQtyUnits: number
  lineUnitFactor: number
  schemeUnitFactor: number
  schemePaidQtyUnits: number
  schemeFreeQtyUnits: number
}): SchemeFreeUnitsResult {
  const { paidQtyUnits, lineUnitFactor, schemeUnitFactor, schemePaidQtyUnits, schemeFreeQtyUnits } = input
  const none = (reason: WholesaleIneligibleReason, paidSchemeUnits = 0, multiples = 0): SchemeFreeUnitsResult => ({
    eligible: false,
    reason,
    paidSchemeUnits,
    multiples,
    freeSchemeUnits: 0,
    freeQtyUnits: 0,
  })
  if (!Number.isInteger(paidQtyUnits) || paidQtyUnits <= 0 || !Number.isInteger(lineUnitFactor) || lineUnitFactor <= 0 || !Number.isInteger(schemeUnitFactor) || schemeUnitFactor <= 0) {
    return none('scheme_unit_conversion_not_integral')
  }
  const paidBase = paidQtyUnits * lineUnitFactor
  if (paidBase % schemeUnitFactor !== 0) return none('scheme_unit_conversion_not_integral')
  const paidSchemeUnits = paidBase / schemeUnitFactor
  const multiples = Math.floor(paidSchemeUnits / Math.max(1, schemePaidQtyUnits))
  if (multiples < 1) return none('scheme_min_paid_not_met', paidSchemeUnits, 0)
  const freeSchemeUnits = multiples * schemeFreeQtyUnits
  const freeBase = freeSchemeUnits * schemeUnitFactor
  if (freeBase % lineUnitFactor !== 0) return none('scheme_unit_conversion_not_integral', paidSchemeUnits, multiples)
  const freeQtyUnits = freeBase / lineUnitFactor
  if (freeQtyUnits <= 0) return none('scheme_min_paid_not_met', paidSchemeUnits, multiples)
  return { eligible: true, paidSchemeUnits, multiples, freeSchemeUnits, freeQtyUnits }
}

/** Rank eligible schemes for display/selection: same party/product tier order, then priority, effectiveFrom, code. */
export function sortEligibleSchemes<T extends WholesaleSchemeLike>(
  schemes: T[],
  ctx: { businessDate: string; customer: WholesaleCustomerContext; product: WholesaleProductContext },
): T[] {
  const eligible = schemes.filter((s) => wholesaleSchemeScopeMismatch(s, ctx) === null)
  eligible.sort((a, b) => {
    const diff = wholesaleRuleScore(b, ctx) - wholesaleRuleScore(a, ctx)
    if (diff !== 0) return diff
    if (b.priority !== a.priority) return b.priority - a.priority
    if (b.effectiveFrom !== a.effectiveFrom) return b.effectiveFrom < a.effectiveFrom ? -1 : 1
    if (a.code !== b.code) return a.code < b.code ? -1 : 1
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  })
  return eligible
}

/**
 * Scheme GST policy gate. Posting free units requires the store policy to be explicitly
 * configured; the policy value must be one of the supported synthetic options. Returns
 * null when posting free units is allowed, otherwise the blocking code/reason.
 */
export function schemeGstPolicyGate(policy: string | null | undefined, usesFreeUnits: boolean): { allowed: true } | { allowed: false; code: 'WHOLESALE_SCHEME_GST_POLICY_UNCONFIGURED' | 'WHOLESALE_SCHEME_GST_POLICY_UNSUPPORTED'; reason: WholesaleIneligibleReason; message: string } {
  if (!usesFreeUnits) return { allowed: true }
  if (!policy) {
    return {
      allowed: false,
      code: 'WHOLESALE_SCHEME_GST_POLICY_UNCONFIGURED',
      reason: 'scheme_policy_unconfigured',
      message:
        'Free trade-scheme units are blocked because the scheme GST valuation / credit-note policy is not configured. An owner must record the synthetic policy and reference in Wholesale pricing → Scheme GST policy before free units can be billed.',
    }
  }
  if (!(SUPPORTED_SCHEME_GST_POLICIES as readonly string[]).includes(policy)) {
    return {
      allowed: false,
      code: 'WHOLESALE_SCHEME_GST_POLICY_UNSUPPORTED',
      reason: 'scheme_policy_unsupported',
      message: `Scheme GST policy "${policy}" is not supported by this application; free units remain blocked. Configure the supported synthetic zero-value free supply policy or keep free units off-system.`,
    }
  }
  return { allowed: true }
}

/** True when the policy qualifies the supported zero-value free-unit treatment. */
export function isZeroValueFreeSupply(policy: string | null | undefined): boolean {
  return policy === 'zero_value_free_supply'
}
