import { divRound, roundHalfUp } from './money'

export interface TaxLineInput {
  /** Quantity times per-unit price, before discount. Integer paise. */
  grossPaise: number
  /** Absolute discount allocated to the line. Integer paise. */
  discountPaise?: number
  /** GST rate in basis points (e.g. 1200 = 12%). */
  rateBp: number
  /** Whether the entered price is tax-inclusive (Indian MRP default). */
  taxInclusive: boolean
  /** IGST applies when the place of supply differs from the store state. */
  interState?: boolean
}

export interface TaxLineResult {
  grossPaise: number
  discountPaise: number
  netPaise: number
  taxablePaise: number
  taxPaise: number
  cgstPaise: number
  sgstPaise: number
  igstPaise: number
  totalPaise: number
}

/**
 * Deterministic line tax computation. `totalPaise` is quantity*price minus
 * discount (tax-inclusive) or plus tax (tax-exclusive).
 *
 * - Inclusive: taxable = round(net * 10000 / (10000 + rate)); tax = net - taxable.
 * - Exclusive: taxable = net; tax = round(net * rate / 10000); total = net + tax.
 * - Intra-state tax splits into CGST then SGST = remainder (CGST rounds half-up).
 */
export function calculateLineTax(input: TaxLineInput): TaxLineResult {
  const grossPaise = Math.trunc(input.grossPaise)
  const discountPaise = Math.trunc(input.discountPaise ?? 0)
  if (!Number.isSafeInteger(grossPaise) || grossPaise < 0) throw new RangeError('grossPaise must be a non-negative integer')
  if (!Number.isSafeInteger(discountPaise) || discountPaise < 0) throw new RangeError('discountPaise must be a non-negative integer')
  if (discountPaise > grossPaise) throw new RangeError('discount cannot exceed gross amount')
  if (!Number.isInteger(input.rateBp) || input.rateBp < 0 || input.rateBp > 10000) throw new RangeError('rateBp must be an integer between 0 and 10000')
  const netPaise = grossPaise - discountPaise
  const rate = input.rateBp
  let taxablePaise: number
  let taxPaise: number
  if (input.taxInclusive) {
    taxablePaise = roundHalfUp(BigInt(netPaise) * 10000n, 10000n + BigInt(rate))
    taxPaise = netPaise - taxablePaise
  } else {
    taxablePaise = netPaise
    taxPaise = roundHalfUp(BigInt(netPaise) * BigInt(rate), 10000n)
  }
  const totalPaise = input.taxInclusive ? netPaise : taxablePaise + taxPaise
  let cgstPaise = 0
  let sgstPaise = 0
  let igstPaise = 0
  if (input.interState) {
    igstPaise = taxPaise
  } else {
    cgstPaise = roundHalfUp(taxPaise, 2)
    sgstPaise = taxPaise - cgstPaise
  }
  return { grossPaise, discountPaise, netPaise, taxablePaise, taxPaise, cgstPaise, sgstPaise, igstPaise, totalPaise }
}

/** Round an invoice total to the nearest whole rupee; returns signed paise. */
export function roundOffToRupee(totalPaise: number): number {
  return divRound(totalPaise, 100) * 100 - totalPaise
}

/**
 * Allocate a bill-level discount across lines proportionally to their net
 * amounts; the returned shares always sum exactly to billDiscountPaise.
 */
export function allocateBillDiscount(netAmounts: number[], billDiscountPaise: number): number[] {
  if (!Number.isInteger(billDiscountPaise) || billDiscountPaise < 0) throw new RangeError('bill discount must be non-negative integer paise')
  const total = netAmounts.reduce((a, b) => a + b, 0)
  if (billDiscountPaise > total) throw new RangeError('bill discount cannot exceed bill net amount')
  if (total === 0) return netAmounts.map(() => 0)
  const base = netAmounts.map((n) => Math.floor((billDiscountPaise * n) / total))
  let rem = billDiscountPaise - base.reduce((a, b) => a + b, 0)
  const order = netAmounts
    .map((n, i) => ({ i, frac: (billDiscountPaise * n) % total }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i)
  for (const { i } of order) {
    if (rem <= 0) break
    base[i] += 1
    rem -= 1
  }
  return base
}
