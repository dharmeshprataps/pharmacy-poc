import { describe, expect, it } from 'vitest'
import {
  DEFAULT_DISCOUNT_THRESHOLDS,
  computeLotCogsReversal,
  computeReturnReversal,
  computeRoundoffReversal,
  deriveUnitMrpPaise,
  priceBill,
  type PricingLineInput,
} from '../../src/server/services/pricing'
import { allocateByWeights, roundHalfUp } from '../../src/shared/money'
import { unitMrpPaise } from '../../src/shared/units'
import { AppError } from '../../src/shared/errors'

/** One loose-tablet line priced from a single lot. */
function looseLine(overrides: Partial<PricingLineInput> = {}): PricingLineInput {
  return {
    productId: 'p-para',
    unitCode: 'tablet',
    qtyUnits: 3,
    qtyBase: 3,
    unitFactor: 1,
    allocations: [{ lotId: 'lot-1', qtyBase: 3, mrpPaise: 8000, packSizeBase: 10, unitCostMicros: 500_000_000 }],
    rateBp: 1200,
    taxInclusive: true,
    interState: false,
    hsn: '30049099',
    ...overrides,
  }
}

function codeOf(fn: () => unknown): string {
  try {
    fn()
  } catch (error) {
    if (error instanceof AppError) return error.code
    throw error
  }
  throw new Error('expected the call to throw')
}

describe('POS-03/POS-04 unit MRP and unit conversion', () => {
  it('derives per-sale-unit MRP from the pack MRP with half-up rounding', () => {
    // ₹80 strip of 10 → ₹8 per loose tablet; one pack → ₹80.
    expect(deriveUnitMrpPaise({ mrpPaise: 8000, packSizeBase: 10 }, 1)).toBe(800)
    expect(deriveUnitMrpPaise({ mrpPaise: 8000, packSizeBase: 10 }, 10)).toBe(8000)
    // ₹90 strip of 6 → loose ₹15; pack ₹90.
    expect(deriveUnitMrpPaise({ mrpPaise: 9000, packSizeBase: 6 }, 1)).toBe(1500)
    expect(deriveUnitMrpPaise({ mrpPaise: 9000, packSizeBase: 6 }, 6)).toBe(9000)
    // Non-divisible MRPs round half-up: ₹10 / 3 → 3.333 → 333 paise; 101/3 → 33.67 → 34.
    expect(deriveUnitMrpPaise({ mrpPaise: 1000, packSizeBase: 3 }, 1)).toBe(333)
    expect(deriveUnitMrpPaise({ mrpPaise: 101, packSizeBase: 3 }, 1)).toBe(34)
    // Matches the shared unit helper exactly.
    for (const [mrp, pack, factor] of [
      [8000, 10, 1],
      [8000, 10, 10],
      [4500, 10, 1],
      [12000, 5, 1],
      [12000, 5, 5],
      [333, 7, 7],
    ] as const) {
      expect(deriveUnitMrpPaise({ mrpPaise: mrp, packSizeBase: pack }, factor)).toBe(unitMrpPaise(mrp, pack, factor))
    }
  })

  it('rounds a loose sale of 3 from a ₹80 strip to exactly ₹24 gross and ₹21.43 taxable', () => {
    const bill = priceBill({ lines: [looseLine()] })
    const line = bill.lines[0]
    expect(line.unitMrpPaise).toBe(800)
    expect(line.unitPricePaise).toBe(800)
    expect(line.priceOverridden).toBe(false)
    expect(line.grossPaise).toBe(2400)
    expect(line.discountPaise).toBe(0)
    // 2400 * 10000 / 11200 = 2142.857 → 2143 taxable; tax = 257.
    expect(line.taxablePaise).toBe(2143)
    expect(line.taxPaise).toBe(257)
    expect(line.cgstPaise).toBe(129)
    expect(line.sgstPaise).toBe(128)
    expect(line.igstPaise).toBe(0)
    expect(line.lineTotalPaise).toBe(2400)
    // landed cost ₹5/tablet × 3 = 1500 paise.
    expect(line.cogsPaise).toBe(1500)
    expect(bill.totals).toMatchObject({
      grossPaise: 2400,
      discountPaise: 0,
      taxablePaise: 2143,
      cgstPaise: 129,
      sgstPaise: 128,
      igstPaise: 0,
      taxPaise: 257,
      roundoffPaise: 0,
      totalPaise: 2400,
      cogsPaise: 1500,
    })
    expect(bill.warnings).toEqual([])
    expect(bill.discountViolations).toEqual([])
  })

  it('prices a whole pack at the pack MRP and keeps inclusive tax exact', () => {
    const bill = priceBill({
      lines: [
        looseLine({
          unitCode: 'pack',
          qtyUnits: 1,
          qtyBase: 10,
          unitFactor: 10,
          allocations: [{ lotId: 'lot-1', qtyBase: 10, mrpPaise: 8000, packSizeBase: 10, unitCostMicros: 500_000_000 }],
        }),
      ],
    })
    const line = bill.lines[0]
    expect(line.unitMrpPaise).toBe(8000)
    expect(line.grossPaise).toBe(8000)
    expect(line.taxablePaise).toBe(7143)
    expect(line.cgstPaise).toBe(429)
    expect(line.sgstPaise).toBe(428)
    expect(line.cgstPaise + line.sgstPaise).toBe(line.taxPaise)
    expect(line.taxablePaise + line.taxPaise).toBe(line.lineTotalPaise)
    expect(line.cogsPaise).toBe(5000)
  })
})

describe('POS-04 lot MRP, FEFO allocations and tax breakdown', () => {
  it('sums gross from each allocation lot MRP when no override is given (2+3 of 5)', () => {
    const bill = priceBill({
      lines: [
        looseLine({
          qtyUnits: 5,
          qtyBase: 5,
          allocations: [
            { lotId: 'fefo-a', qtyBase: 2, mrpPaise: 3000, packSizeBase: 10, unitCostMicros: 180_000_000 },
            { lotId: 'fefo-b', qtyBase: 3, mrpPaise: 3200, packSizeBase: 10, unitCostMicros: 190_000_000 },
          ],
        }),
      ],
    })
    const line = bill.lines[0]
    expect(line.unitMrpPaise).toBe(300) // minimum derived unit MRP (price cap)
    expect(line.unitPricePaise).toBe(300)
    // 2 × ₹3 + 3 × ₹3.20 = ₹6 + ₹9.60 = ₹15.60.
    expect(line.grossPaise).toBe(1560)
    expect(line.allocations.map((a) => a.grossPaise)).toEqual([600, 960])
    expect(line.allocations.map((a) => a.cogsPaise)).toEqual([360, 570])
    expect(line.cogsPaise).toBe(930)
    // 1560 * 10000 / 11200 = 1392.857 → 1393; tax 167; CGST 84, SGST 83.
    expect(line.taxablePaise).toBe(1393)
    expect(line.taxPaise).toBe(167)
    expect(line.cgstPaise).toBe(84)
    expect(line.sgstPaise).toBe(83)
    expect(line.lineTotalPaise).toBe(1560)
  })

  it('caps an explicit override at the minimum derived unit MRP and uses override × qtyUnits', () => {
    // 5 loose units with an explicit ₹3.00 price (allowed: equal to min unit MRP 300).
    const bill = priceBill({
      lines: [
        looseLine({
          qtyUnits: 5,
          qtyBase: 5,
          unitPricePaise: 300,
          allocations: [
            { lotId: 'fefo-a', qtyBase: 2, mrpPaise: 3000, packSizeBase: 10, unitCostMicros: 180_000_000 },
            { lotId: 'fefo-b', qtyBase: 3, mrpPaise: 3200, packSizeBase: 10, unitCostMicros: 190_000_000 },
          ],
        }),
      ],
    })
    expect(bill.lines[0].priceOverridden).toBe(true)
    expect(bill.lines[0].grossPaise).toBe(1500)
    // 1500 * 10000 / 11200 = 1339.285 → 1339; tax 161; CGST 81, SGST 80.
    expect(bill.lines[0].taxablePaise).toBe(1339)
    expect(bill.lines[0].cgstPaise).toBe(81)
    expect(bill.lines[0].sgstPaise).toBe(80)
    expect(bill.lines[0].lineTotalPaise).toBe(1500)

    // ₹3.01 is above the cheapest allocated lot's unit MRP (₹3.00) → rejected.
    expect(
      codeOf(() =>
        priceBill({
          lines: [
            looseLine({
              qtyUnits: 5,
              qtyBase: 5,
              unitPricePaise: 301,
              allocations: [
                { lotId: 'fefo-a', qtyBase: 2, mrpPaise: 3000, packSizeBase: 10, unitCostMicros: 180_000_000 },
                { lotId: 'fefo-b', qtyBase: 3, mrpPaise: 3200, packSizeBase: 10, unitCostMicros: 190_000_000 },
              ],
            }),
          ],
        }),
      ),
    ).toBe('PRICE_ABOVE_MRP')
    // Zero/negative/non-integer prices are invalid.
    expect(codeOf(() => priceBill({ lines: [looseLine({ unitPricePaise: 0 })] }))).toBe('INVALID_PRICE')
    expect(codeOf(() => priceBill({ lines: [looseLine({ unitPricePaise: -5 })] }))).toBe('INVALID_PRICE')
    expect(codeOf(() => priceBill({ lines: [looseLine({ unitPricePaise: 800.5 })] }))).toBe('INVALID_PRICE')
  })

  it('computes tax-exclusive and inter-state IGST correctly', () => {
    const packExclusive = {
      unitCode: 'pack',
      qtyUnits: 1,
      qtyBase: 10,
      unitFactor: 10,
      unitPricePaise: 1000,
      taxInclusive: false,
      allocations: [{ lotId: 'lot-1', qtyBase: 10, mrpPaise: 8000, packSizeBase: 10, unitCostMicros: 500_000_000 }],
    } satisfies Partial<PricingLineInput>
    const exclusive = priceBill({ lines: [looseLine({ ...packExclusive })] })
    expect(exclusive.lines[0]).toMatchObject({ grossPaise: 1000, taxablePaise: 1000, taxPaise: 120, cgstPaise: 60, sgstPaise: 60, igstPaise: 0, lineTotalPaise: 1120 })

    const interstate = priceBill({ lines: [looseLine({ ...packExclusive, interState: true })] })
    expect(interstate.lines[0]).toMatchObject({ taxablePaise: 1000, taxPaise: 120, cgstPaise: 0, sgstPaise: 0, igstPaise: 120, lineTotalPaise: 1120 })

    const inclusiveIgst = priceBill({ lines: [looseLine({ interState: true })] })
    expect(inclusiveIgst.lines[0]).toMatchObject({ taxablePaise: 2143, taxPaise: 257, cgstPaise: 0, sgstPaise: 0, igstPaise: 257, lineTotalPaise: 2400 })
    expect(inclusiveIgst.totals.igstPaise).toBe(257)
    expect(inclusiveIgst.totals.cgstPaise + inclusiveIgst.totals.sgstPaise).toBe(0)
  })

  it('allocates a bill discount exactly across lines before tax and reconciles invoice totals', () => {
    const bill = priceBill({
      lines: [
        looseLine(), // 2400
        looseLine({
          unitCode: 'pack',
          qtyUnits: 1,
          qtyBase: 10,
          unitFactor: 10,
          allocations: [{ lotId: 'lot-1', qtyBase: 10, mrpPaise: 8000, packSizeBase: 10, unitCostMicros: 500_000_000 }],
        }), // 8000
      ],
      billDiscountPaise: 1000,
    })
    expect(bill.lines.map((l) => l.billDiscountSharePaise)).toEqual([231, 769])
    expect(bill.lines.reduce((s, l) => s + l.billDiscountSharePaise, 0)).toBe(1000)
    expect(bill.lines[0]).toMatchObject({ grossPaise: 2400, discountPaise: 231, taxablePaise: 1937, taxPaise: 232, cgstPaise: 116, sgstPaise: 116, lineTotalPaise: 2169 })
    expect(bill.lines[1]).toMatchObject({ grossPaise: 8000, discountPaise: 769, taxablePaise: 6456, taxPaise: 775, cgstPaise: 388, sgstPaise: 387, lineTotalPaise: 7231 })
    expect(bill.totals).toMatchObject({
      grossPaise: 10400,
      discountPaise: 1000,
      taxablePaise: 8393,
      cgstPaise: 504,
      sgstPaise: 503,
      taxPaise: 1007,
      totalPaise: 9400,
    })
    // Invoice total = sum(line totals) and = taxable + CGST + SGST.
    expect(bill.totals.totalPaise).toBe(bill.lines.reduce((s, l) => s + l.lineTotalPaise, 0))
    expect(bill.totals.totalPaise).toBe(bill.totals.taxablePaise + bill.totals.cgstPaise + bill.totals.sgstPaise + bill.totals.igstPaise)
    expect(bill.totals.grossPaise - bill.totals.discountPaise).toBe(bill.totals.totalPaise)
  })

  it('supports optional whole-rupee round-off and stores it in the payable', () => {
    const up = priceBill({ lines: [looseLine({ unitPricePaise: 299 })], roundOff: true })
    expect(up.lines[0].grossPaise).toBe(897)
    expect(up.lines[0].lineTotalPaise).toBe(897)
    expect(up.roundoffPaise).toBe(3)
    expect(up.totals.totalPaise).toBe(900)
    expect(priceBill({ lines: [looseLine({ unitPricePaise: 299 })], roundOff: false }).totals.totalPaise).toBe(897)

    const down = priceBill({
      lines: [looseLine({ qtyUnits: 1, qtyBase: 1, unitPricePaise: 201, allocations: [{ lotId: 'lot-1', qtyBase: 1, mrpPaise: 8000, packSizeBase: 10, unitCostMicros: 500_000_000 }] })],
      roundOff: true,
    })
    expect(down.roundoffPaise).toBe(-1)
    expect(down.totals.totalPaise).toBe(200)
  })

  it('reports below-cost lines as warnings without blocking, and emits no warning at/above cost', () => {
    const below = priceBill({
      lines: [
        looseLine({
          allocations: [{ lotId: 'lot-1', qtyBase: 3, mrpPaise: 8000, packSizeBase: 10, unitCostMicros: 1_000_000_000 }],
        }),
      ],
    })
    // taxable 2143 < COGS 3000.
    expect(below.lines[0].cogsPaise).toBe(3000)
    expect(below.lines[0].belowCost).toBe(true)
    expect(below.warnings).toHaveLength(1)
    expect(below.warnings[0]).toMatchObject({ code: 'BELOW_COST', index: 0, productId: 'p-para', taxablePaise: 2143, cogsPaise: 3000 })
    expect(below.totals.totalPaise).toBe(2400)

    const atCost = priceBill({
      lines: [looseLine({ allocations: [{ lotId: 'lot-1', qtyBase: 3, mrpPaise: 8000, packSizeBase: 10, unitCostMicros: 500_000_000 }] })],
    })
    expect(atCost.lines[0].belowCost).toBe(false)
    expect(atCost.warnings).toEqual([])
  })
})

describe('POS-03 discount thresholds and pricing validation', () => {
  it('allows discounts at the 10% default threshold and flags anything above it', () => {
    const atLimit = priceBill({ lines: [looseLine({ discountPaise: 240 })] })
    expect(atLimit.discountViolations).toEqual([])
    const overLine = priceBill({ lines: [looseLine({ discountPaise: 241 })] })
    expect(overLine.discountViolations).toHaveLength(1)
    expect(overLine.discountViolations[0]).toMatchObject({ scope: 'line', index: 0, amountPaise: 241, basePaise: 2400, thresholdBp: 1000 })

    const billAtLimit = priceBill({ lines: [looseLine()], billDiscountPaise: 240 })
    expect(billAtLimit.discountViolations).toEqual([])
    const billOver = priceBill({ lines: [looseLine()], billDiscountPaise: 241 })
    expect(billOver.discountViolations).toEqual([expect.objectContaining({ scope: 'bill', amountPaise: 241, basePaise: 2400, thresholdBp: 1000 })])

    // Thresholds are configurable; zero means only an explicit override can discount.
    const strict = priceBill({ lines: [looseLine({ discountPaise: 1 })], thresholds: { lineBp: 0, billBp: 0 } })
    expect(strict.discountViolations).toHaveLength(1)
    expect(strict.discountViolations[0].thresholdBp).toBe(0)
    const generous = priceBill({ lines: [looseLine({ discountPaise: 600 })], thresholds: { lineBp: 2500, billBp: 2500 } })
    expect(generous.discountViolations).toEqual([])
    expect(DEFAULT_DISCOUNT_THRESHOLDS).toEqual({ lineBp: 1000, billBp: 1000 })
  })

  it('rejects impossible discounts, quantities and allocations with stable codes', () => {
    expect(codeOf(() => priceBill({ lines: [looseLine({ discountPaise: -1 })] }))).toBe('INVALID_DISCOUNT')
    expect(codeOf(() => priceBill({ lines: [looseLine({ discountPaise: 2401 })] }))).toBe('DISCOUNT_EXCEEDS_GROSS')
    expect(codeOf(() => priceBill({ lines: [looseLine()], billDiscountPaise: 2401 }))).toBe('BILL_DISCOUNT_EXCEEDS_NET')
    expect(codeOf(() => priceBill({ lines: [looseLine()], billDiscountPaise: -1 }))).toBe('INVALID_DISCOUNT')
    expect(codeOf(() => priceBill({ lines: [] }))).toBe('EMPTY_SALE')
    expect(codeOf(() => priceBill({ lines: [looseLine({ qtyUnits: 0, qtyBase: 0 })] }))).toBe('INVALID_QUANTITY')
    expect(codeOf(() => priceBill({ lines: [looseLine({ qtyUnits: 1.5 })] }))).toBe('INVALID_QUANTITY')
    expect(codeOf(() => priceBill({ lines: [looseLine({ qtyBase: 4 })] }))).toBe('QUANTITY_CONVERSION_MISMATCH')
    expect(codeOf(() => priceBill({ lines: [looseLine({ allocations: [] })] }))).toBe('ALLOCATION_MISMATCH')
    expect(
      codeOf(() => priceBill({ lines: [looseLine({ allocations: [{ lotId: 'lot-1', qtyBase: 2, mrpPaise: 8000, packSizeBase: 10, unitCostMicros: 500_000_000 }] })] })),
    ).toBe('ALLOCATION_MISMATCH')
    expect(codeOf(() => priceBill({ lines: [looseLine({ allocations: [{ lotId: 'lot-1', qtyBase: 3, mrpPaise: 8000, packSizeBase: 10, unitCostMicros: -1 }] })] }))).toBe('INVALID_COST')
    expect(codeOf(() => priceBill({ lines: [looseLine({ rateBp: 10001 })] }))).toBe('INVALID_TAX_RATE')
  })
})

describe('POS-09 cumulative return reversals', () => {
  const para3 = {
    grossPaise: 2400,
    discountPaise: 0,
    taxablePaise: 2143,
    cgstPaise: 129,
    sgstPaise: 128,
    igstPaise: 0,
    totalPaise: 2400,
    cogsPaise: 1500,
  }

  it('reverses 1 then 1 then 1 and reproduces the original inclusive tax exactly', () => {
    const r1 = computeReturnReversal({ soldQtyBase: 3, alreadyReturnedQtyBase: 0, returnQtyBase: 1, amounts: para3, taxInclusive: true })
    expect(r1).toEqual({ grossPaise: 800, discountPaise: 0, taxablePaise: 714, cgstPaise: 43, sgstPaise: 43, igstPaise: 0, totalPaise: 800, cogsPaise: 500 })
    const r2 = computeReturnReversal({ soldQtyBase: 3, alreadyReturnedQtyBase: 1, returnQtyBase: 1, amounts: para3, taxInclusive: true })
    expect(r2).toEqual({ grossPaise: 800, discountPaise: 0, taxablePaise: 715, cgstPaise: 43, sgstPaise: 42, igstPaise: 0, totalPaise: 800, cogsPaise: 500 })
    const r3 = computeReturnReversal({ soldQtyBase: 3, alreadyReturnedQtyBase: 2, returnQtyBase: 1, amounts: para3, taxInclusive: true })
    expect(r3).toEqual({ grossPaise: 800, discountPaise: 0, taxablePaise: 714, cgstPaise: 43, sgstPaise: 43, igstPaise: 0, totalPaise: 800, cogsPaise: 500 })
    for (const [key, original] of Object.entries(para3)) {
      const sum = [r1, r2, r3].reduce((s, r) => s + (r as unknown as Record<string, number>)[key], 0)
      expect(sum, `sum of ${key}`).toBe(original)
    }
    for (const r of [r1, r2, r3]) {
      expect(r.taxablePaise + r.cgstPaise + r.sgstPaise).toBe(r.totalPaise)
      expect(r.grossPaise - r.discountPaise).toBe(r.totalPaise)
    }
  })

  it('handles a tax-exclusive discounted line: gross = taxable + discount, full return exact', () => {
    const amounts = {
      grossPaise: 3000,
      discountPaise: 300,
      taxablePaise: 2700,
      cgstPaise: 162,
      sgstPaise: 162,
      igstPaise: 0,
      totalPaise: 3024,
      cogsPaise: 1800,
    }
    const r1 = computeReturnReversal({ soldQtyBase: 3, alreadyReturnedQtyBase: 0, returnQtyBase: 1, amounts, taxInclusive: false })
    expect(r1).toEqual({ grossPaise: 1000, discountPaise: 100, taxablePaise: 900, cgstPaise: 54, sgstPaise: 54, igstPaise: 0, totalPaise: 1008, cogsPaise: 600 })
    const r2 = computeReturnReversal({ soldQtyBase: 3, alreadyReturnedQtyBase: 1, returnQtyBase: 1, amounts, taxInclusive: false })
    expect(r2).toEqual({ grossPaise: 1000, discountPaise: 100, taxablePaise: 900, cgstPaise: 54, sgstPaise: 54, igstPaise: 0, totalPaise: 1008, cogsPaise: 600 })
    const r3 = computeReturnReversal({ soldQtyBase: 3, alreadyReturnedQtyBase: 2, returnQtyBase: 1, amounts, taxInclusive: false })
    expect(r3).toEqual({ grossPaise: 1000, discountPaise: 100, taxablePaise: 900, cgstPaise: 54, sgstPaise: 54, igstPaise: 0, totalPaise: 1008, cogsPaise: 600 })
    for (const [key, original] of Object.entries(amounts)) {
      const sum = [r1, r2, r3].reduce((s, r) => s + (r as unknown as Record<string, number>)[key], 0)
      expect(sum, `sum of ${key}`).toBe(original)
    }
    for (const r of [r1, r2, r3]) {
      expect(r.taxablePaise + r.cgstPaise + r.sgstPaise).toBe(r.totalPaise)
      expect(r.taxablePaise + r.discountPaise).toBe(r.grossPaise)
    }
  })

  it('reverses inter-state IGST proportionally and rejects over-return', () => {
    const amounts = { ...para3, cgstPaise: 0, sgstPaise: 0, igstPaise: 257 }
    const r = computeReturnReversal({ soldQtyBase: 3, alreadyReturnedQtyBase: 0, returnQtyBase: 1, amounts, taxInclusive: true })
    expect(r.igstPaise).toBe(86)
    expect(r.cgstPaise).toBe(0)
    expect(r.sgstPaise).toBe(0)
    expect(r.taxablePaise + r.igstPaise).toBe(r.totalPaise)
    expect(() => computeReturnReversal({ soldQtyBase: 3, alreadyReturnedQtyBase: 3, returnQtyBase: 1, amounts, taxInclusive: true })).toThrow(/exceeds/)
    expect(() => computeReturnReversal({ soldQtyBase: 3, alreadyReturnedQtyBase: 0, returnQtyBase: 0, amounts, taxInclusive: true })).toThrow()
  })

  it('reverses allocation COGS and invoice round-off with cumulative rounding', () => {
    // 5 units FEFO: lot A qty 2 (COGS 360 = 180/unit), lot B qty 3 (COGS 570 = 190/unit).
    expect(computeLotCogsReversal(360, 2, 0, 1)).toBe(180)
    expect(computeLotCogsReversal(360, 2, 1, 1)).toBe(180)
    expect(computeLotCogsReversal(570, 3, 0, 1)).toBe(190)
    expect(computeLotCogsReversal(570, 3, 2, 1)).toBe(190)
    expect([1, 2, 3].reduce((s, q) => s + computeLotCogsReversal(570, 3, q - 1, 1), 0)).toBe(570)

    // Invoice line total 897 with round-off +3 → 900. Three one-unit returns.
    const r1 = computeRoundoffReversal(3, 897, 0, 299)
    const r2 = computeRoundoffReversal(3, 897, 299, 299)
    const r3 = computeRoundoffReversal(3, 897, 598, 299)
    expect(r1 + r2 + r3).toBe(3)
    expect(computeRoundoffReversal(0, 897, 0, 299)).toBe(0)
    // Negative round-off (201 → 200) is reversed exactly once enough units are returned.
    expect(computeRoundoffReversal(-1, 201, 0, 100)).toBe(0)
    expect(computeRoundoffReversal(-1, 201, 100, 101)).toBe(-1)
    expect(computeRoundoffReversal(-1, 201, 0, 100) + computeRoundoffReversal(-1, 201, 100, 101)).toBe(-1)
  })

  it('fuzzes 600 random invoices/return sequences: identities hold, increments non-negative, full return exact', () => {
    // Deterministic LCG so failures are reproducible.
    let state = 0x12345678
    const rand = () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0
      return state / 0x100000000
    }
    const rint = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1))
    const rates = [0, 500, 1200, 1800, 2800]
    for (let t = 0; t < 600; t++) {
      const soldQty = rint(1, 12)
      const rateBp = rates[rint(0, rates.length - 1)]
      const taxInclusive = rand() < 0.7
      const grossPaise = rint(1, 5000)
      const discountPaise = rint(0, Math.min(grossPaise, Math.floor(grossPaise * 0.4)))
      const net = grossPaise - discountPaise
      let taxablePaise: number
      let taxPaise: number
      if (taxInclusive) {
        taxablePaise = roundHalfUp(BigInt(net) * 10000n, 10000n + BigInt(rateBp))
        taxPaise = net - taxablePaise
      } else {
        taxablePaise = net
        taxPaise = roundHalfUp(BigInt(net) * BigInt(rateBp), 10000n)
      }
      const cgstPaise = roundHalfUp(taxPaise, 2)
      const sgstPaise = taxPaise - cgstPaise
      const totalPaise = taxInclusive ? net : net + taxPaise
      const cogsPaise = rint(0, 5000)
      const amounts = { grossPaise, discountPaise, taxablePaise, cgstPaise, sgstPaise, igstPaise: 0, totalPaise, cogsPaise }
      // Partition soldQty into random return quantities.
      const returns: number[] = []
      let remaining = soldQty
      while (remaining > 0) {
        const take = rint(1, Math.min(remaining, 4))
        returns.push(take)
        remaining -= take
      }
      const sums = { grossPaise: 0, discountPaise: 0, taxablePaise: 0, cgstPaise: 0, sgstPaise: 0, igstPaise: 0, totalPaise: 0, cogsPaise: 0 }
      let already = 0
      for (const qty of returns) {
        const r = computeReturnReversal({ soldQtyBase: soldQty, alreadyReturnedQtyBase: already, returnQtyBase: qty, amounts, taxInclusive })
        already += qty
        for (const key of Object.keys(sums) as Array<keyof typeof sums>) {
          expect(r[key], `case ${t} ${key} non-negative`).toBeGreaterThanOrEqual(0)
          sums[key] += r[key]
        }
        expect(r.taxablePaise + r.cgstPaise + r.sgstPaise + r.igstPaise, `case ${t} taxable+tax=total`).toBe(r.totalPaise)
        expect(r.grossPaise, `case ${t} gross identity`).toBe((taxInclusive ? r.totalPaise : r.taxablePaise) + r.discountPaise)
      }
      expect(already).toBe(soldQty)
      for (const key of Object.keys(sums) as Array<keyof typeof sums>) {
        expect(sums[key], `case ${t} sum ${key}`).toBe(amounts[key])
      }
    }
  })

  it('also reconciles allocated shares with the shared exact-sum helper', () => {
    const shares = allocateByWeights(1000, [2400, 8000])
    expect(shares.reduce((s, x) => s + x, 0)).toBe(1000)
    // Rounding helper sanity used by the pricing tests above.
    expect(roundHalfUp(1, 2)).toBe(1)
    expect(roundHalfUp(24000000, 11200)).toBe(2143)
  })
})
