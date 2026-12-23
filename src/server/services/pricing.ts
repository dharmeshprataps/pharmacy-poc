/**
 * Pure pricing, tax, discount-threshold and return-reversal arithmetic for the
 * POS (POS-03 / POS-04 / POS-09). Nothing in this module touches the database
 * or HTTP layer; callers resolve products, lots, rules and actors and pass the
 * already validated values in. All amounts are integer paise and all rates are
 * integer basis points.
 *
 * Pricing contract (documented so the API/UI and tests share one meaning):
 * - A sale unit has `factor` base units. The derived unit MRP for one lot is
 *   roundHalfUp(lot.mrp_paise * factor, lot.pack_size_base) (shared/units.ts).
 * - With no explicit `unitPricePaise`, each lot allocation contributes
 *   roundHalfUp(unitMrp * allocationQtyBase, factor) to the gross amount. This
 *   makes a single-lot line exactly `unitMrp * qtyUnits` and lets one pack be
 *   split across cost layers without losing paise.
 * - With an explicit `unitPricePaise` (per sale unit), gross = price * qtyUnits
 *   and the price must be positive and <= the *minimum* derived unit MRP of the
 *   allocated lots (never above MRP).
 * - `discountPaise` is the line discount; `billDiscountPaise` is allocated over
 *   the line nets proportionally with the exact-sum helper in shared/tax.ts.
 *   Tax is computed on gross minus the total (line + bill-share) discount.
 * - Tax-inclusive lines: taxable = roundHalfUp(net * 10000, 10000 + rate),
 *   tax = net - taxable, total = net. Tax-exclusive lines: taxable = net,
 *   tax = roundHalfUp(net * rate, 10000), total = taxable + tax. Intra-state
 *   tax is split CGST = roundHalfUp(tax, 2), SGST = tax - CGST; inter-state
 *   uses IGST = tax.
 * - Below-cost means the line's taxable revenue is less than its COGS; it
 *   yields a warning by default (the caller may enforce a configured policy).
 * - Discount thresholds default to 10% per line and 10% per bill (see
 *   DEFAULT_DISCOUNT_THRESHOLDS); the sale service reads configurable values
 *   from store settings and requires `sale.discount.override` to exceed them.
 */
import { allocateBillDiscount, calculateLineTax, roundOffToRupee } from '../../shared/tax'
import { allocateProportional, roundHalfUp } from '../../shared/money'
import { unitMrpPaise } from '../../shared/units'
import { badRequest } from '../../shared/errors'

export const DEFAULT_DISCOUNT_THRESHOLDS = { lineBp: 1000, billBp: 1000 } as const

export interface PricingThresholds {
  lineBp: number
  billBp: number
}

export interface PricingAllocationInput {
  lotId: string
  qtyBase: number
  /** Lot MRP per pack (`lots.mrp_paise`), not per base unit. */
  mrpPaise: number
  /** Pack size at receipt (`lots.pack_size_base`). */
  packSizeBase: number
  /** Landed cost in micro-paise per base unit. */
  unitCostMicros: number
}

export interface PricingLineInput {
  productId: string
  unitCode: string
  /** Billable (paid) sale units. STK-01 wholesale: free units are separate in `freeQtyUnits`. */
  qtyUnits: number
  /** Total physical base units to allocate: `(qtyUnits + freeQtyUnits) * unitFactor`. */
  qtyBase: number
  /** `product_units.factor_to_base` for the chosen sale unit. */
  unitFactor: number
  /**
   * STK-01 wholesale trade-scheme free units (same sale unit). They are allocated/COGS'd
   * and snapshotted but carry zero taxable value under the supported `zero_value_free_supply`
   * policy: gross is `unitPricePaise × qtyUnits` (paid units only). Default 0 (retail).
   */
  freeQtyUnits?: number
  unitPricePaise?: number
  discountPaise?: number
  /**
   * POS-11: the portion of `discountPaise` that is an authorized, rule-based offer
   * discount (settled by the offer engine). It is included in the line discount and
   * tax base, but excluded from the cashier manual-discount threshold check.
   */
  offerDiscountPaise?: number
  allocations: PricingAllocationInput[]
  rateBp: number
  taxInclusive: boolean
  interState: boolean
  hsn: string
}

export interface PricedAllocation extends PricingAllocationInput {
  /** Derived per-sale-unit MRP for this lot. */
  unitMrpPaise: number
  /** Gross value contributed by this allocation (paise). */
  grossPaise: number
  /** COGS of this allocation: roundHalfUp(unitCostMicros * qtyBase, 1e6). */
  cogsPaise: number
}

export interface PricedLine {
  productId: string
  unitCode: string
  /** Billable (paid) sale units. */
  qtyUnits: number
  /** Total physical base units allocated (paid + free). */
  qtyBase: number
  /** STK-01: free sale units included in `qtyBase`; zero value (default 0 for retail). */
  freeQtyUnits: number
  unitFactor: number
  /** Minimum derived unit MRP across allocated lots (the price cap). */
  unitMrpPaise: number
  /** Effective per-sale-unit price: explicit override, else the minimum unit MRP. */
  unitPricePaise: number
  priceOverridden: boolean
  grossPaise: number
  /** Discount entered against this line before bill-discount allocation. */
  lineDiscountPaise: number
  billDiscountSharePaise: number
  /** Total discount on the line (line discount + bill share). */
  discountPaise: number
  /** Authorized POS-11 offer discount included in `discountPaise` (excluded from cashier thresholds). */
  offerDiscountPaise: number
  taxablePaise: number
  taxPaise: number
  taxRateBp: number
  taxInclusive: boolean
  cgstPaise: number
  sgstPaise: number
  igstPaise: number
  lineTotalPaise: number
  cogsPaise: number
  hsn: string
  belowCost: boolean
  allocations: PricedAllocation[]
}

export interface DiscountViolation {
  scope: 'line' | 'bill'
  /** Zero-based line index for `scope: 'line'`. */
  index?: number
  productId?: string
  amountPaise: number
  basePaise: number
  thresholdBp: number
  message: string
}

export interface PricingWarning {
  code: 'BELOW_COST'
  message: string
  index: number
  productId: string
  taxablePaise: number
  cogsPaise: number
}

export interface PricedBill {
  lines: PricedLine[]
  billDiscountPaise: number
  lineDiscountPaise: number
  roundOff: boolean
  roundoffPaise: number
  totals: {
    grossPaise: number
    discountPaise: number
    offerDiscountPaise: number
    taxablePaise: number
    cgstPaise: number
    sgstPaise: number
    igstPaise: number
    taxPaise: number
    roundoffPaise: number
    totalPaise: number
    cogsPaise: number
    lineTotalPaise: number
  }
  warnings: PricingWarning[]
  discountViolations: DiscountViolation[]
}

export interface PricingBillInput {
  lines: PricingLineInput[]
  billDiscountPaise?: number
  roundOff?: boolean
  thresholds?: PricingThresholds
}

function asInt(value: unknown, code: string, message: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) throw badRequest(code, message)
  return value
}

/**
 * Derive the per-sale-unit MRP for a lot and sale unit. Exposed for the quote
 * preview and tests; mirrors shared/units.ts `unitMrpPaise`.
 */
export function deriveUnitMrpPaise(allocation: Pick<PricingAllocationInput, 'mrpPaise' | 'packSizeBase'>, unitFactor: number): number {
  return unitMrpPaise(allocation.mrpPaise, allocation.packSizeBase, unitFactor)
}

interface BaseLine {
  input: PricingLineInput
  unitMrpPaise: number
  unitPricePaise: number
  priceOverridden: boolean
  grossPaise: number
  lineDiscountPaise: number
  offerDiscountPaise: number
  netPaise: number
  cogsPaise: number
  allocations: PricedAllocation[]
}

function computeBaseLine(input: PricingLineInput): BaseLine {
  if (!input || typeof input !== 'object') throw badRequest('VALIDATION_ERROR', 'Each sale line must be an object')
  const qtyUnits = asInt(input.qtyUnits, 'INVALID_QUANTITY', 'Quantity must be a positive whole number of sale units')
  if (qtyUnits <= 0) throw badRequest('INVALID_QUANTITY', 'Quantity must be a positive whole number of sale units')
  const unitFactor = asInt(input.unitFactor, 'INVALID_UNIT_FACTOR', 'Sale unit conversion must be a positive integer')
  if (unitFactor <= 0) throw badRequest('INVALID_UNIT_FACTOR', 'Sale unit conversion must be a positive integer')
  const qtyBase = asInt(input.qtyBase, 'INVALID_QUANTITY', 'Sale quantity in base units must be a positive integer')
  const freeQtyUnits = asInt(input.freeQtyUnits ?? 0, 'INVALID_QUANTITY', 'Free quantity must be a non-negative whole number of sale units')
  if (freeQtyUnits < 0) throw badRequest('INVALID_QUANTITY', 'Free quantity must be a non-negative whole number of sale units')
  // STK-01 wholesale: total physical base = (paid units + free units) × factor. Retail has freeQtyUnits 0.
  if (qtyBase !== (qtyUnits + freeQtyUnits) * unitFactor) {
    throw badRequest('QUANTITY_CONVERSION_MISMATCH', 'Base quantity must equal (paid + free) sale units times the unit conversion factor', {
      qtyUnits,
      freeQtyUnits,
      unitFactor,
      qtyBase,
    })
  }
  if (!Array.isArray(input.allocations) || input.allocations.length === 0) {
    throw badRequest('ALLOCATION_MISMATCH', 'A sale line must be allocated to at least one stock lot')
  }
  if (!Number.isInteger(input.rateBp) || input.rateBp < 0 || input.rateBp > 10000) {
    throw badRequest('INVALID_TAX_RATE', 'Tax rate must be an integer between 0 and 10000 basis points')
  }
  let allocatedBase = 0
  let minUnitMrp = Number.POSITIVE_INFINITY
  const pricedAllocations: PricedAllocation[] = []
  for (const alloc of input.allocations) {
    const allocQty = asInt(alloc.qtyBase, 'INVALID_QUANTITY', 'Each lot allocation must be a positive whole number of base units')
    if (allocQty <= 0) throw badRequest('INVALID_QUANTITY', 'Each lot allocation must be a positive whole number of base units')
    if (alloc.mrpPaise < 0 || !Number.isInteger(alloc.mrpPaise)) throw badRequest('INVALID_MRP', 'Lot MRP must be a non-negative integer paise amount')
    if (alloc.packSizeBase < 1 || !Number.isInteger(alloc.packSizeBase)) throw badRequest('INVALID_PACK', 'Lot pack size must be a positive integer')
    if (alloc.unitCostMicros < 0 || !Number.isInteger(alloc.unitCostMicros)) throw badRequest('INVALID_COST', 'Landed cost must be a non-negative integer micro-paise amount')
    allocatedBase += allocQty
    const unitMrp = deriveUnitMrpPaise(alloc, unitFactor)
    minUnitMrp = Math.min(minUnitMrp, unitMrp)
    const allocGross = roundHalfUp(BigInt(unitMrp) * BigInt(allocQty), BigInt(unitFactor))
    const allocCogs = roundHalfUp(BigInt(alloc.unitCostMicros) * BigInt(allocQty), 1_000_000n)
    pricedAllocations.push({ ...alloc, unitMrpPaise: unitMrp, grossPaise: allocGross, cogsPaise: allocCogs })
  }
  if (allocatedBase !== qtyBase) {
    throw badRequest('ALLOCATION_MISMATCH', 'Lot allocations must add up to the requested base quantity', {
      qtyBase,
      allocatedBase,
    })
  }
  const cogsPaise = pricedAllocations.reduce((sum, a) => sum + a.cogsPaise, 0)
  let unitPricePaise: number
  let grossPaise: number
  let priceOverridden = false
  if (input.unitPricePaise !== undefined) {
    unitPricePaise = asInt(input.unitPricePaise, 'INVALID_PRICE', 'Unit price must be a positive integer paise amount')
    if (unitPricePaise <= 0) throw badRequest('INVALID_PRICE', 'Unit price must be a positive integer paise amount')
    if (unitPricePaise > minUnitMrp) {
      throw badRequest('PRICE_ABOVE_MRP', 'The sale price cannot exceed the lot MRP for the chosen unit', {
        unitPricePaise,
        unitMrpPaise: minUnitMrp,
        productId: input.productId,
        unitCode: input.unitCode,
      })
    }
    priceOverridden = true
    grossPaise = unitPricePaise * qtyUnits
  } else {
    unitPricePaise = minUnitMrp
    grossPaise = pricedAllocations.reduce((sum, a) => sum + a.grossPaise, 0)
  }
  const lineDiscountPaise = asInt(input.discountPaise ?? 0, 'INVALID_DISCOUNT', 'Line discount must be a non-negative integer paise amount')
  if (lineDiscountPaise < 0) throw badRequest('INVALID_DISCOUNT', 'Line discount must be a non-negative integer paise amount')
  if (lineDiscountPaise > grossPaise) {
    throw badRequest('DISCOUNT_EXCEEDS_GROSS', 'Line discount cannot exceed the line gross amount', {
      productId: input.productId,
      discountPaise: lineDiscountPaise,
      grossPaise,
    })
  }
  const offerDiscountPaise = asInt(input.offerDiscountPaise ?? 0, 'INVALID_OFFER_DISCOUNT', 'Offer discount must be a non-negative integer paise amount')
  if (offerDiscountPaise < 0 || offerDiscountPaise > lineDiscountPaise) {
    throw badRequest('INVALID_OFFER_DISCOUNT', 'Offer discount must be between 0 and the line discount', {
      productId: input.productId,
      offerDiscountPaise,
      discountPaise: lineDiscountPaise,
    })
  }
  return {
    input,
    unitMrpPaise: minUnitMrp,
    unitPricePaise,
    priceOverridden,
    grossPaise,
    lineDiscountPaise,
    offerDiscountPaise,
    netPaise: grossPaise - lineDiscountPaise,
    cogsPaise,
    allocations: pricedAllocations,
  }
}

function normalizeThresholds(thresholds?: PricingThresholds): PricingThresholds {
  const fallback = DEFAULT_DISCOUNT_THRESHOLDS
  if (!thresholds) return { ...fallback }
  const lineBp = Number.isInteger(thresholds.lineBp) ? thresholds.lineBp : fallback.lineBp
  const billBp = Number.isInteger(thresholds.billBp) ? thresholds.billBp : fallback.billBp
  return {
    lineBp: Math.min(Math.max(lineBp, 0), 10000),
    billBp: Math.min(Math.max(billBp, 0), 10000),
  }
}

/**
 * Price a complete bill: line gross/MRP validation, exact bill-discount
 * allocation, per-line GST, optional whole-rupee round-off, below-cost
 * warnings and discount-threshold violations.
 */
export function priceBill(input: PricingBillInput): PricedBill {
  if (!input || !Array.isArray(input.lines) || input.lines.length === 0) {
    throw badRequest('EMPTY_SALE', 'A sale must contain at least one line')
  }
  const thresholds = normalizeThresholds(input.thresholds)
  const bases = input.lines.map(computeBaseLine)
  const totalNet = bases.reduce((sum, b) => sum + b.netPaise, 0)
  const billDiscountPaise = asInt(input.billDiscountPaise ?? 0, 'INVALID_DISCOUNT', 'Bill discount must be a non-negative integer paise amount')
  if (billDiscountPaise < 0) throw badRequest('INVALID_DISCOUNT', 'Bill discount must be a non-negative integer paise amount')
  if (billDiscountPaise > totalNet) {
    throw badRequest('BILL_DISCOUNT_EXCEEDS_NET', 'Bill discount cannot exceed the net value of the bill', {
      billDiscountPaise,
      netPaise: totalNet,
    })
  }
  const shares = allocateBillDiscount(
    bases.map((b) => b.netPaise),
    billDiscountPaise,
  )
  const warnings: PricingWarning[] = []
  const discountViolations: DiscountViolation[] = []
  const lines: PricedLine[] = bases.map((base, index) => {
    const share = shares[index] ?? 0
    const totalDiscount = base.lineDiscountPaise + share
    const tax = calculateLineTax({
      grossPaise: base.grossPaise,
      discountPaise: totalDiscount,
      rateBp: base.input.rateBp,
      taxInclusive: base.input.taxInclusive,
      interState: base.input.interState,
    })
    const belowCost = tax.taxablePaise < base.cogsPaise
    if (belowCost) {
      warnings.push({
        code: 'BELOW_COST',
        message: `Sale of ${base.input.productId} is below landed cost (taxable ${tax.taxablePaise} paise vs COGS ${base.cogsPaise} paise)`,
        index,
        productId: base.input.productId,
        taxablePaise: tax.taxablePaise,
        cogsPaise: base.cogsPaise,
      })
    }
    // POS-11: an authorized offer discount is pre-approved by the rule; only the manual
    // (non-offer) part of the line discount counts against the cashier threshold.
    const manualLineDiscountPaise = base.lineDiscountPaise - base.offerDiscountPaise
    if (base.grossPaise > 0 && manualLineDiscountPaise * 10000 > thresholds.lineBp * base.grossPaise) {
      discountViolations.push({
        scope: 'line',
        index,
        productId: base.input.productId,
        amountPaise: manualLineDiscountPaise,
        basePaise: base.grossPaise,
        thresholdBp: thresholds.lineBp,
        message: `Line discount exceeds the ${(thresholds.lineBp / 100).toFixed(2)}% cashier limit`,
      })
    }
    return {
      productId: base.input.productId,
      unitCode: base.input.unitCode,
      qtyUnits: base.input.qtyUnits,
      qtyBase: base.input.qtyBase,
      freeQtyUnits: base.input.freeQtyUnits ?? 0,
      unitFactor: base.input.unitFactor,
      unitMrpPaise: base.unitMrpPaise,
      unitPricePaise: base.unitPricePaise,
      priceOverridden: base.priceOverridden,
      grossPaise: tax.grossPaise,
      lineDiscountPaise: base.lineDiscountPaise,
      billDiscountSharePaise: share,
      discountPaise: tax.discountPaise,
      offerDiscountPaise: base.offerDiscountPaise,
      taxablePaise: tax.taxablePaise,
      taxPaise: tax.taxPaise,
      taxRateBp: base.input.rateBp,
      taxInclusive: base.input.taxInclusive,
      cgstPaise: tax.cgstPaise,
      sgstPaise: tax.sgstPaise,
      igstPaise: tax.igstPaise,
      lineTotalPaise: tax.totalPaise,
      cogsPaise: base.cogsPaise,
      hsn: base.input.hsn,
      belowCost,
      allocations: base.allocations,
    }
  })
  if (totalNet > 0 && billDiscountPaise * 10000 > thresholds.billBp * totalNet) {
    discountViolations.push({
      scope: 'bill',
      amountPaise: billDiscountPaise,
      basePaise: totalNet,
      thresholdBp: thresholds.billBp,
      message: `Bill discount exceeds the ${(thresholds.billBp / 100).toFixed(2)}% cashier limit`,
    })
  }
  const sum = (pick: (line: PricedLine) => number) => lines.reduce((acc, line) => acc + pick(line), 0)
  const lineTotalPaise = sum((l) => l.lineTotalPaise)
  const roundoffPaise = input.roundOff ? roundOffToRupee(lineTotalPaise) : 0
  const totals = {
    grossPaise: sum((l) => l.grossPaise),
    discountPaise: sum((l) => l.discountPaise),
    offerDiscountPaise: sum((l) => l.offerDiscountPaise),
    taxablePaise: sum((l) => l.taxablePaise),
    cgstPaise: sum((l) => l.cgstPaise),
    sgstPaise: sum((l) => l.sgstPaise),
    igstPaise: sum((l) => l.igstPaise),
    taxPaise: sum((l) => l.taxPaise),
    roundoffPaise,
    totalPaise: lineTotalPaise + roundoffPaise,
    cogsPaise: sum((l) => l.cogsPaise),
    lineTotalPaise,
  }
  return {
    lines,
    billDiscountPaise,
    lineDiscountPaise: sum((l) => l.lineDiscountPaise),
    roundOff: Boolean(input.roundOff),
    roundoffPaise,
    totals,
    warnings,
    discountViolations,
  }
}

export interface ReturnableAmounts {
  grossPaise: number
  discountPaise: number
  taxablePaise: number
  cgstPaise: number
  sgstPaise: number
  igstPaise: number
  totalPaise: number
  cogsPaise: number
}

export interface ReturnReversalInput {
  soldQtyBase: number
  alreadyReturnedQtyBase: number
  returnQtyBase: number
  amounts: ReturnableAmounts
  /** Original line tax mode: inclusive gross = total + discount, exclusive gross = taxable + discount. */
  taxInclusive: boolean
}

export interface ReturnReversal {
  grossPaise: number
  discountPaise: number
  taxablePaise: number
  cgstPaise: number
  sgstPaise: number
  igstPaise: number
  totalPaise: number
  cogsPaise: number
}

/**
 * Cumulative-rounding reversal for a sales return (POS-09). For every bucket
 * B and cumulative returned quantity q the reversed amount is
 * roundHalfUp(B * q, soldQty); a return takes the difference between the
 * cumulative value after and before the return. That makes a full return
 * reverse the original amount *exactly* regardless of how many partial returns
 * preceded it, and keeps every partial return proportional.
 *
 * Accounting identities are preserved per return: taxable + tax = total,
 * gross = total + discount (tax-inclusive) or taxable + discount
 * (tax-exclusive), and CGST + SGST (or IGST) = tax; every increment is
 * non-negative and a full return reproduces the original buckets exactly.
 */
export function computeReturnReversal(input: ReturnReversalInput): ReturnReversal {
  const { soldQtyBase, alreadyReturnedQtyBase, returnQtyBase, amounts, taxInclusive } = input
  if (!Number.isInteger(soldQtyBase) || soldQtyBase <= 0) throw new RangeError('soldQtyBase must be a positive integer')
  if (!Number.isInteger(alreadyReturnedQtyBase) || alreadyReturnedQtyBase < 0) throw new RangeError('alreadyReturnedQtyBase must be a non-negative integer')
  if (!Number.isInteger(returnQtyBase) || returnQtyBase <= 0) throw new RangeError('returnQtyBase must be a positive integer')
  const after = alreadyReturnedQtyBase + returnQtyBase
  if (after > soldQtyBase) throw new RangeError('return quantity exceeds sold quantity')
  const cum = (amount: number, qty: number) => allocateProportional(amount, qty, soldQtyBase)
  const diff = (amount: number) => cum(amount, after) - cum(amount, alreadyReturnedQtyBase)
  // Independent cumulative rounding stays non-negative and exact at full
  // return. Dependent buckets are derived so the accounting identities hold for
  // every partial return: taxable + tax = total, gross = total + discount.
  const taxablePaise = diff(amounts.taxablePaise)
  const cgstPaise = diff(amounts.cgstPaise)
  const sgstPaise = diff(amounts.sgstPaise)
  const igstPaise = diff(amounts.igstPaise)
  const taxPaise = cgstPaise + sgstPaise + igstPaise
  const totalPaise = taxablePaise + taxPaise
  const discountPaise = diff(amounts.discountPaise)
  const grossPaise = (taxInclusive ? totalPaise : taxablePaise) + discountPaise
  const cogsPaise = diff(amounts.cogsPaise)
  return { grossPaise, discountPaise, taxablePaise, cgstPaise, sgstPaise, igstPaise, totalPaise, cogsPaise }
}

/**
 * COGS reversal for one original lot allocation, using the same cumulative
 * rounding as the line-level buckets. A full return of the allocation returns
 * its exact original COGS.
 */
export function computeLotCogsReversal(originalCogsPaise: number, soldQtyBase: number, alreadyReturnedQtyBase: number, returnQtyBase: number): number {
  if (!Number.isInteger(soldQtyBase) || soldQtyBase <= 0) throw new RangeError('soldQtyBase must be a positive integer')
  if (!Number.isInteger(alreadyReturnedQtyBase) || alreadyReturnedQtyBase < 0) throw new RangeError('alreadyReturnedQtyBase must be a non-negative integer')
  if (!Number.isInteger(returnQtyBase) || returnQtyBase <= 0) throw new RangeError('returnQtyBase must be a positive integer')
  const after = alreadyReturnedQtyBase + returnQtyBase
  if (after > soldQtyBase) throw new RangeError('return quantity exceeds allocation quantity')
  return allocateProportional(originalCogsPaise, after, soldQtyBase) - allocateProportional(originalCogsPaise, alreadyReturnedQtyBase, soldQtyBase)
}

/**
 * Reversal of the invoice round-off for a return. Round-off is a single
 * invoice-level amount; it is reversed proportionally to cumulative returned
 * line value so a full return reverses the exact original round-off.
 */
export function computeRoundoffReversal(
  roundoffPaise: number,
  invoiceLineTotalPaise: number,
  previouslyReturnedLineTotalPaise: number,
  returnLineTotalPaise: number,
): number {
  if (roundoffPaise === 0) return 0
  if (invoiceLineTotalPaise <= 0) return 0
  const before = allocateProportional(roundoffPaise, previouslyReturnedLineTotalPaise, invoiceLineTotalPaise)
  const after = allocateProportional(roundoffPaise, previouslyReturnedLineTotalPaise + returnLineTotalPaise, invoiceLineTotalPaise)
  const value = after - before
  return value === 0 ? 0 : value
}
