import { describe, expect, it } from 'vitest'
import {
  classifyProductMatch,
  deriveUnitDefs,
  fuzzyDistanceThreshold,
  fuzzyMatchScore,
  levenshteinDistance,
  normalizeSearchText,
  validateProductUnitsForProduct,
} from '../../src/server/services/catalog'
import { paymentDueDate, supplierReturnDeadline } from '../../src/server/services/suppliers'

describe('MD-04 search normalisation, ranking and bounded typo fallback', () => {
  it('normalises punctuation, case and whitespace', () => {
    expect(normalizeSearchText('  Demo-Para  500mg ')).toBe('demo para 500mg')
    expect(normalizeSearchText('Démo A')).toBe('demo a')
    expect(normalizeSearchText('!!!')).toBe('')
  })

  it('computes bounded Levenshtein distance and typo budgets', () => {
    expect(levenshteinDistance('parra', 'para')).toBe(1)
    expect(levenshteinDistance('para', 'para')).toBe(0)
    expect(levenshteinDistance('paracetamol', 'para', 2)).toBeGreaterThan(2)
    expect(fuzzyDistanceThreshold('parra')).toBe(1)
    expect(fuzzyDistanceThreshold('parra 500')).toBe(2)
    expect(fuzzyDistanceThreshold('a')).toBe(0)
    // Whole-string and token-level fallback both work.
    expect(fuzzyMatchScore('parra 500', 'Para 500')).toBe(1)
    expect(fuzzyMatchScore('parra 500', 'Demo Para 500')).toBe(1)
    expect(fuzzyMatchScore('zzzzzz', 'Demo Para 500')).toBeNull()
  })

  it('ranks exact barcode > sku > alias > name > prefix > contains > fuzzy', () => {
    const candidate = {
      skuCode: 'DEMO-A-10',
      name: 'Demo A 10mg',
      brand: 'Demo',
      genericName: 'Synthetic active',
      barcode: '8901234567890',
      aliases: [{ alias: 'Pain Relief A', kind: 'name' }],
    }
    expect(classifyProductMatch('8901234567890', candidate)).toMatchObject({ matchType: 'barcode', rank: 0 })
    expect(classifyProductMatch('demo-a-10', candidate)).toMatchObject({ matchType: 'sku', rank: 1 })
    expect(classifyProductMatch('Pain Relief A', candidate)).toMatchObject({ matchType: 'alias', rank: 2 })
    expect(classifyProductMatch('Demo A 10mg', candidate)).toMatchObject({ matchType: 'name_exact', rank: 3 })
    expect(classifyProductMatch('Demo A', candidate)).toMatchObject({ matchType: 'prefix', rank: 4 })
    expect(classifyProductMatch('A 10mg', candidate)).toMatchObject({ matchType: 'contains', rank: 5 })
    expect(classifyProductMatch('Dmeo A 10mg', candidate)).toMatchObject({ matchType: 'fuzzy', rank: 7 })
    expect(classifyProductMatch('unrelated text', candidate)).toBeNull()
  })

  it('keeps two strengths as distinct candidates when both share a manufacturer barcode', () => {
    const low = { skuCode: 'DEMO-B-10', name: 'Demo B', strength: '10 mg', barcode: '8909999999999', aliases: [] }
    const high = { skuCode: 'DEMO-B-20', name: 'Demo B', strength: '20 mg', barcode: '8909999999999', aliases: [] }
    const q = '8909999999999'
    const matches = [low, high].map((c) => classifyProductMatch(q, c))
    expect(matches.every((m) => m?.matchType === 'barcode' && m.rank === 0)).toBe(true)
    expect('strength' in low && low.strength).toBe('10 mg')
    expect(high.strength).toBe('20 mg')
  })

  it('does not fuzzy-match very short or unrelated queries', () => {
    expect(fuzzyMatchScore('zz', 'Demo Para 500')).toBeNull()
    expect(fuzzyMatchScore('completely different', 'Demo Para 500')).toBeNull()
  })
})

describe('MD-03 unit hierarchy derivation and validation', () => {
  it('derives loose base + pack + box units for a splittable strip of 10', () => {
    const units = deriveUnitDefs({ baseUnitLabel: 'tablet', packLabel: 'Strip of 10 tablets', packSizeBase: 10, splittable: true, boxesPerCase: 10 })
    expect(units.map((u) => [u.code, u.factorToBase])).toEqual([
      ['tablet', 1],
      ['pack', 10],
      ['box', 100],
    ])
    expect(units[0]).toMatchObject({ canSell: true, canPurchase: true, isDefaultSale: true })
    expect(units[1]).toMatchObject({ canSell: true, canPurchase: true, isDefaultPurchase: true })
    expect(units[2]).toMatchObject({ canSell: true, canPurchase: true })
    expect(() => validateProductUnitsForProduct(units, 10, true)).not.toThrow()
  })

  it('keeps non-splittable products whole-pack only', () => {
    const units = deriveUnitDefs({ baseUnitLabel: 'tablet', packLabel: 'Bottle of 20 tablets', packSizeBase: 20, splittable: false })
    expect(units.find((u) => u.factorToBase === 1)?.canSell).toBe(false)
    expect(units.find((u) => u.factorToBase === 20)?.canSell).toBe(true)
    expect(() => validateProductUnitsForProduct(units, 20, false)).not.toThrow()
    // Attempting to make the loose base unit sellable is rejected.
    const bad = units.map((u) => (u.factorToBase === 1 ? { ...u, canSell: true } : u))
    expect(() => validateProductUnitsForProduct(bad, 20, false)).toThrowError(/Non-splittable/)
  })

  it('rejects fractional or misaligned factors, missing base/pack and splittable base not for sale', () => {
    expect(() =>
      validateProductUnitsForProduct(
        [
          { code: 'tablet', label: 'tablet', factorToBase: 1, canSell: true, canPurchase: true },
          { code: 'pack', label: 'pack', factorToBase: 12, canSell: true, canPurchase: true },
        ],
        10,
        true,
      ),
    ).toThrowError(/align with the pack size/)
    expect(() =>
      validateProductUnitsForProduct([{ code: 'pack', label: 'pack', factorToBase: 10, canSell: true, canPurchase: true }], 10, true),
    ).toThrowError(/base unit with factor 1/)
    expect(() =>
      validateProductUnitsForProduct(
        [
          { code: 'tablet', label: 'tablet', factorToBase: 1, canSell: false, canPurchase: true },
          { code: 'pack', label: 'pack', factorToBase: 10, canSell: true, canPurchase: true },
        ],
        10,
        true,
      ),
    ).toThrowError(/must allow sale of the base/)
  })

  it('treats a pack size of one as a single whole unit', () => {
    const units = deriveUnitDefs({ baseUnitLabel: 'bottle', packLabel: 'Bottle of 100 ml', packSizeBase: 1, splittable: false })
    expect(units).toHaveLength(1)
    expect(units[0]).toMatchObject({ code: 'bottle', factorToBase: 1, canSell: true, canPurchase: true, isDefaultSale: true })
    expect(() => validateProductUnitsForProduct(units, 1, false)).not.toThrow()
  })
})

describe('PUR-01 supplier terms date helpers', () => {
  it('computes supplier due dates from integer payment terms', () => {
    const terms = { supplierId: 's', code: 'S', name: 'Supplier', active: true, paymentTermsDays: 30, creditLimitPaise: 0, leadTimeDays: 2, returnWindowDays: 45, returnTermsVerified: true }
    expect(paymentDueDate(terms, '2026-12-22')).toBe('2027-01-21')
    expect(paymentDueDate({ ...terms, paymentTermsDays: 0 }, '2026-12-22')).toBe('2026-12-22')
    expect(paymentDueDate({ ...terms, paymentTermsDays: 15 }, '2027-01-20')).toBe('2027-02-04')
  })

  it('returns a return deadline only when terms are verified', () => {
    const terms = { supplierId: 's', code: 'S', name: 'Supplier', active: true, paymentTermsDays: 0, creditLimitPaise: 0, leadTimeDays: 0, returnWindowDays: 45, returnTermsVerified: true }
    expect(supplierReturnDeadline(terms, '2027-02-28')).toBe('2027-01-14')
    expect(supplierReturnDeadline({ ...terms, returnTermsVerified: false }, '2027-02-28')).toBeNull()
    expect(supplierReturnDeadline({ ...terms, returnWindowDays: 0 }, '2027-02-28')).toBe('2027-02-28')
  })
})
