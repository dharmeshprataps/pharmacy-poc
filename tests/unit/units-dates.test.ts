import { describe, expect, it } from 'vitest'
import { validateUnitDefs, unitsToBase, unitMrpPaise, type UnitDef } from '../../src/shared/units'
import { addDays, daysBetween, fiscalYearFor, normalizeExpiry, validateFiscalYear } from '../../src/shared/dates'

const stripUnits: UnitDef[] = [
  { code: 'tablet', label: 'Tablet', factorToBase: 1, canSell: true, canPurchase: true },
  { code: 'strip', label: 'Strip of 10', factorToBase: 10, canSell: true, canPurchase: true, isDefaultSale: true, isDefaultPurchase: true },
]
const bottleUnits: UnitDef[] = [{ code: 'bottle', label: 'Bottle', factorToBase: 1, canSell: true, canPurchase: true, isDefaultSale: true, isDefaultPurchase: true }]

describe('MD-03 exact pack conversions', () => {
  it('converts strips and loose units into one base quantity', () => {
    expect(unitsToBase(3, stripUnits[0])).toBe(3)
    expect(unitsToBase(1, stripUnits[1])).toBe(10)
    expect(unitsToBase(1, stripUnits[1]) + unitsToBase(3, stripUnits[0])).toBe(13)
  })
  it('rejects fractional, zero and negative units', () => {
    expect(() => unitsToBase(1.5, stripUnits[0])).toThrow()
    expect(() => unitsToBase(0, stripUnits[0])).toThrow()
    expect(() => unitsToBase(-2, stripUnits[0])).toThrow()
  })
  it('keeps non-splittable bottle whole by exposing only factor 1', () => {
    expect(() => validateUnitDefs(bottleUnits)).not.toThrow()
    expect(unitsToBase(2, bottleUnits[0])).toBe(2)
  })
  it('requires a base unit and at least one sale and purchase unit', () => {
    expect(() => validateUnitDefs([])).toThrow()
    expect(() => validateUnitDefs([{ code: 'strip', label: 'Strip', factorToBase: 10, canSell: true, canPurchase: true }])).toThrow()
  })
  it('derives loose unit MRP from pack MRP: ₹80/strip of 10 → ₹8/tablet', () => {
    expect(unitMrpPaise(8000, 10, 10)).toBe(8000)
    expect(unitMrpPaise(8000, 10, 1)).toBe(800)
    expect(unitMrpPaise(3000, 10, 1)).toBe(300)
  })
})

describe('dates and expiry precision', () => {
  it('computes Indian fiscal year boundaries', () => {
    expect(fiscalYearFor('2026-04-01')).toMatchObject({ start: '2026-04-01', end: '2027-03-31', label: '2026-27' })
    expect(fiscalYearFor('2026-03-31')).toMatchObject({ start: '2025-04-01', end: '2026-03-31', label: '2025-26' })
    expect(validateFiscalYear('2026-04-01', '2027-03-31').label).toBe('2026-27')
    expect(() => validateFiscalYear('2026-01-01', '2026-12-31')).toThrow()
  })
  it('normalizes month-only expiry to the conservative month end', () => {
    expect(normalizeExpiry('2027-02', 'month')).toBe('2027-02-28')
    expect(normalizeExpiry('02/2028', 'month')).toBe('2028-02-29')
    expect(normalizeExpiry('2027-02-15', 'month')).toBe('2027-02-28')
    expect(normalizeExpiry('2027-02-28', 'month')).toBe('2027-02-28')
    expect(normalizeExpiry('2027-02-15', 'day')).toBe('2027-02-15')
    expect(() => normalizeExpiry('2027-02-30', 'day')).toThrow()
  })
  it('does calendar-day arithmetic', () => {
    expect(addDays('2026-12-22', 30)).toBe('2027-01-21')
    expect(daysBetween('2026-12-22', '2027-01-21')).toBe(30)
  })
})
