import { describe, expect, it } from 'vitest'
import { formatPaise, formatRateBp, parseRupeesToPaise } from '../../src/shared/money'
import { allocateBillDiscount, calculateLineTax, roundOffToRupee } from '../../src/shared/tax'
import { allocateByWeights, divRound, roundHalfUp } from '../../src/shared/money'

describe('money helpers', () => {
  it('rounds half-up for positive and symmetric negatives', () => {
    expect(roundHalfUp(5, 2)).toBe(3)
    expect(roundHalfUp(4, 3)).toBe(1)
    expect(roundHalfUp(-5, 2)).toBe(-3)
    expect(divRound(1, 2)).toBe(1)
  })
  it('parses and formats rupee amounts without floats', () => {
    expect(parseRupeesToPaise('1,234.5')).toBe(123450)
    expect(parseRupeesToPaise('₹0.05')).toBe(5)
    expect(formatPaise(123456)).toBe('₹1,234.56')
    expect(formatRateBp(1200)).toBe('12.00%')
    expect(() => parseRupeesToPaise('1.234')).toThrow()
  })
  it('allocates amounts exactly and deterministically', () => {
    expect(allocateByWeights(100, [1, 1, 1])).toEqual([34, 33, 33])
    expect(allocateByWeights(100, [1, 1, 1]).reduce((a, b) => a + b, 0)).toBe(100)
    expect(allocateBillDiscount([1000, 2000], 300)).toEqual([100, 200])
    expect(allocateBillDiscount([1, 1, 1], 2)).toEqual([1, 1, 0])
  })
  it('rounds invoice totals to whole rupees and returns signed paise', () => {
    expect(roundOffToRupee(12345)).toBe(-45)
    expect(roundOffToRupee(12350)).toBe(50)
    expect(roundOffToRupee(12399)).toBe(1)
    expect(roundOffToRupee(12300)).toBe(0)
  })
})

describe('POS-04 deterministic GST calculation', () => {
  it('splits inclusive 12% tax into CGST and SGST with half-up rounding', () => {
    const r = calculateLineTax({ grossPaise: 2400, rateBp: 1200, taxInclusive: true })
    expect(r.taxablePaise).toBe(2143)
    expect(r.taxPaise).toBe(257)
    expect(r.cgstPaise).toBe(129)
    expect(r.sgstPaise).toBe(128)
    expect(r.totalPaise).toBe(2400)
    expect(r.igstPaise).toBe(0)
  })
  it('computes exclusive tax and IGST for inter-state supply', () => {
    const r = calculateLineTax({ grossPaise: 10000, rateBp: 1800, taxInclusive: false, interState: true })
    expect(r.taxablePaise).toBe(10000)
    expect(r.taxPaise).toBe(1800)
    expect(r.igstPaise).toBe(1800)
    expect(r.cgstPaise + r.sgstPaise).toBe(0)
    expect(r.totalPaise).toBe(11800)
  })
  it('applies line discounts before extracting inclusive tax', () => {
    const r = calculateLineTax({ grossPaise: 2400, discountPaise: 400, rateBp: 1200, taxInclusive: true })
    expect(r.netPaise).toBe(2000)
    expect(r.taxablePaise).toBe(1786)
    expect(r.taxPaise).toBe(214)
    expect(r.totalPaise).toBe(2000)
  })
  it('rejects invalid amounts and discount above gross', () => {
    expect(() => calculateLineTax({ grossPaise: -1, rateBp: 1200, taxInclusive: true })).toThrow()
    expect(() => calculateLineTax({ grossPaise: 100, discountPaise: 101, rateBp: 1200, taxInclusive: true })).toThrow()
    expect(() => calculateLineTax({ grossPaise: 100, rateBp: 10001, taxInclusive: true })).toThrow()
  })
})
