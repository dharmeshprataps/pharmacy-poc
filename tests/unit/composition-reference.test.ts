import { describe, expect, it } from 'vitest'
import {
  canonicalStrength,
  canonicalStrengthTokens,
  compareComposition,
  compositionSignature,
  normalizeCompositionText,
  parseCompositionIngredients,
  referenceSubstitutionBlockers,
  type CompositionComparison,
  type CompositionMismatch,
} from '../../src/server/services/composition-reference'
import type { ProductRow, ProductRuleRow } from '../../src/server/services/inventory-core'

function product(overrides: Partial<ProductRow> = {}): ProductRow {
  return {
    id: 'p-src',
    store_id: 's1',
    sku_code: 'SRC-1',
    name: 'Source Product',
    brand: 'Synthetic Labs',
    generic_name: 'Synthetic active',
    strength: '500 mg',
    dosage_form: 'Tablet',
    route: 'Oral',
    release_type: 'Immediate',
    manufacturer: 'Synthetic Labs',
    pack_size_base: 10,
    pack_label: 'Strip of 10 tablets',
    base_unit_label: 'tablet',
    boxes_per_case: null,
    barcode: null,
    category: 'Synthetic',
    default_rack: 'A-01',
    splittable: 1,
    status: 'active',
    composition_json: JSON.stringify([{ ingredient: 'Synthetic paracetamol', strength: '500 mg' }]),
    provenance_json: '{}',
    notes: null,
    version: 1,
    created_at: '2026-12-22T00:00:00.000Z',
    updated_at: '2026-12-22T00:00:00.000Z',
    ...overrides,
  }
}

function rule(overrides: Partial<ProductRuleRow> = {}): ProductRuleRow {
  return {
    id: 'r1',
    store_id: 's1',
    product_id: 'p-src',
    effective_from: '2020-01-01',
    effective_to: null,
    hsn: '30049099',
    gst_rate_bp: 1200,
    tax_inclusive: 1,
    schedule: 'h',
    prescription_required: 1,
    classification_verified: 1,
    storage_class: 'room',
    source: 'synthetic MD-06 unit fixture',
    verified_at: '2026-12-22T00:00:00.000Z',
    created_by: 'u1',
    created_at: '2026-12-22T00:00:00.000Z',
    ...overrides,
  }
}

describe('MD-06 composition matching — exact reference requires equivalent ingredients, strengths, route, form and release', () => {
  it('returns an exact reference with all match reasons for an identical composition (case/punctuation and 500 mg == 0.5 g equivalent)', () => {
    const source = product()
    const candidate = product({ id: 'p-cand', sku_code: 'CAND-1', name: 'Candidate Brand', composition_json: JSON.stringify([{ ingredient: 'synthetic PARACETAMOL', strength: '0.5 g' }]), strength: '500mg' })
    const result = compareComposition(source, candidate)
    expect(result.exact).toBe(true)
    expect(result.near).toBe(false)
    expect(result.mismatches).toEqual([])
    expect(result.matchReasons).toHaveLength(5)
    expect(result.matchReasons.join(' ')).toMatch(/Active ingredients and per-ingredient strengths match exactly/)
    expect(result.matchReasons.join(' ')).toMatch(/Overall strength matches/)
    expect(result.matchReasons.join(' ')).toMatch(/Route matches/)
    expect(result.matchReasons.join(' ')).toMatch(/Dosage form matches/)
    expect(result.matchReasons.join(' ')).toMatch(/Release characteristics match/)
  })

  it('treats combination strengths/ingredients order-insensitively and canonicalises g/mg/mcg', () => {
    const a = product({
      strength: '5 mg / 500 mg',
      composition_json: JSON.stringify([{ ingredient: 'Synthetic A', strength: '5 mg' }, { ingredient: 'Synthetic B', strength: '500 mg' }]),
    })
    const b = product({
      id: 'p-b', sku_code: 'B',
      strength: '500mg / 5mg',
      composition_json: JSON.stringify([{ ingredient: 'synthetic b', strength: '0.5 g' }, { ingredient: 'synthetic a', strength: '5000 mcg' }]),
    })
    expect(compareComposition(a, b).exact).toBe(true)
    expect(canonicalStrengthTokens('5 mg / 500 mg')).toEqual(['500mg', '5mg'])
    expect(canonicalStrengthTokens('5000 mcg / 0.5 g')).toEqual(['500mg', '5mg'])
    // 5000 mcg is 5 mg, not 500 mg: 5 mg vs 0.5 g is not equivalent.
    expect(canonicalStrengthTokens('5 mg')).toEqual(['5mg'])
    expect(canonicalStrength('500 mg / 5 mg')).toBe(canonicalStrength('5 mg / 500 mg'))
    expect(canonicalStrength('0.5 g')).toBe('500mg')
    expect(canonicalStrength('250 mcg')).toBe('0.25mg')
  })

  it('returns NO exact match for a different strength — the candidate is a near match with explicit STRENGTH mismatch reasons', () => {
    const source = product()
    const stronger = product({ id: 'p-650', sku_code: 'CAND-650', name: 'Candidate 650', strength: '650 mg', composition_json: JSON.stringify([{ ingredient: 'Synthetic paracetamol', strength: '650 mg' }]) })
    const result = compareComposition(source, stronger)
    expect(result.exact).toBe(false)
    expect(result.near).toBe(true)
    const codes = result.mismatches.map((m) => m.code)
    expect(codes).toEqual(expect.arrayContaining(['STRENGTH_MISMATCH', 'INGREDIENTS_OR_STRENGTH_MISMATCH']))
    expect(result.mismatches.find((m) => m.code === 'STRENGTH_MISMATCH')).toMatchObject({ field: 'strength', source: '500 mg', candidate: '650 mg' })
    expect(result.matchReasons.join(' ')).not.toMatch(/strength matches/i)
    expect(result.matchReasons.join(' ')).toMatch(/Route matches/)
  })

  it('returns NO exact match for a different release formulation — near match with RELEASE_TYPE_MISMATCH', () => {
    const source = product()
    const extended = product({ id: 'p-xr', sku_code: 'CAND-XR', name: 'Candidate XR', release_type: 'Extended Release' })
    const result = compareComposition(source, extended)
    expect(result.exact).toBe(false)
    expect(result.near).toBe(true)
    expect(result.mismatches).toHaveLength(1)
    expect(result.mismatches[0]).toMatchObject({ field: 'releaseType', code: 'RELEASE_TYPE_MISMATCH', label: 'Release characteristics', source: 'Immediate', candidate: 'Extended Release' })
    expect(result.matchReasons).toHaveLength(4)
  })

  it('returns NO exact match for a different dosage form or route — both remain near matches', () => {
    const source = product()
    const capsule = product({ id: 'p-cap', sku_code: 'CAND-CAP', dosage_form: 'Capsule' })
    const capsuleResult = compareComposition(source, capsule)
    expect(capsuleResult.exact).toBe(false)
    expect(capsuleResult.near).toBe(true)
    expect(capsuleResult.mismatches.map((m) => m.code)).toEqual(['DOSAGE_FORM_MISMATCH'])

    const rectal = product({ id: 'p-rect', sku_code: 'CAND-RECT', route: 'Rectal' })
    const routeResult = compareComposition(source, rectal)
    expect(routeResult.exact).toBe(false)
    expect(routeResult.near).toBe(true)
    expect(routeResult.mismatches.map((m) => m.code)).toEqual(['ROUTE_MISMATCH'])
  })

  it('does not offer a different active ingredient as a reference or near match', () => {
    const source = product()
    const different = product({ id: 'p-diff', sku_code: 'CAND-DIFF', composition_json: JSON.stringify([{ ingredient: 'Synthetic ibuprofen', strength: '500 mg' }]) })
    const result = compareComposition(source, different)
    expect(result.exact).toBe(false)
    expect(result.near).toBe(false)
    expect(result.sameIngredientNames).toBe(false)
    expect(result.mismatches.map((m) => m.code)).toContain('INGREDIENTS_OR_STRENGTH_MISMATCH')
  })

  it('never treats a missing/unrecorded composition, route, form, release or strength as an exact match', () => {
    const source = product()
    expect(compareComposition(source, product({ composition_json: '[]' })).mismatches.map((m) => m.code)).toContain('COMPOSITION_MISSING')
    expect(compareComposition(source, product({ composition_json: '[]' })).exact).toBe(false)
    expect(compareComposition(source, product({ route: null })).exact).toBe(false)
    expect(compareComposition(source, product({ dosage_form: null })).exact).toBe(false)
    expect(compareComposition(source, product({ release_type: null })).exact).toBe(false)
    expect(compareComposition(source, product({ strength: null })).exact).toBe(false)
    expect(compareComposition(product({ route: null }), product({ route: null })).exact).toBe(false)
  })

  it('parses composition strings and object aliases and hashes a stable signature', () => {
    expect(parseCompositionIngredients('Synthetic A: 5 mg; Synthetic B: 500 mg')).toEqual([]) // string input must be JSON array of entries
    expect(parseCompositionIngredients([{ ingredient: 'A', strength: '5 mg' }, { name: 'B', potency: '10 mg' }, 'C 20 mg', { activeIngredient: 'D', amount: '1 g' }])).toEqual([
      { ingredient: 'A', strength: '5 mg' }, { ingredient: 'B', strength: '10 mg' }, { ingredient: 'C', strength: '20 mg' }, { ingredient: 'D', strength: '1 g' },
    ])
    expect(parseCompositionIngredients('[{"active":"X","strength":"5 mg"}]')).toEqual([{ ingredient: 'X', strength: '5 mg' }])
    expect(parseCompositionIngredients(null)).toEqual([])
    expect(normalizeCompositionText('  Synthetic-Active  (µg) ')).toBe('synthetic active ug')
    const a = compositionSignature(product())
    const b = compositionSignature(product())
    expect(a.key).toBe(b.key)
    expect(a.key).toMatch(/^[0-9a-f]{64}$/)
    expect(compositionSignature(product({ release_type: 'Extended Release' })).key).not.toBe(a.key)
    expect(compositionSignature(product({ composition_json: JSON.stringify([{ ingredient: 'synthetic paracetamol', strength: '0.5 g' }]), strength: '500mg' })).key).toBe(a.key)
  })
})

describe('MD-06 substitution blocker rules (exact match is not sufficient on its own)', () => {
  const exact: CompositionComparison = { exact: true, near: false, sameIngredientNames: true, matchReasons: ['all'], mismatches: [] }
  it('permits an active, verified, same-schedule, same-prescription-requirement exact match', () => {
    expect(referenceSubstitutionBlockers(product(), product({ id: 'p-cand' }), rule(), rule({ product_id: 'p-cand' }), exact)).toEqual([])
  })
  it('blocks unverified/archived/schedule-x/ndps/schedule-mismatch/prescription-requirement-mismatch and non-exact matches', () => {
    const cases: Array<{ name: string; candidate?: Partial<ProductRow>; candidateRule?: Partial<ProductRuleRow>; sourceRule?: Partial<ProductRuleRow>; comparison?: CompositionComparison; code: string }> = [
      { name: 'archived', candidate: { status: 'archived' }, code: 'ARCHIVED' },
      { name: 'unverified classification', candidateRule: { classification_verified: 0 }, code: 'CLASSIFICATION_UNVERIFIED' },
      { name: 'unverified schedule', candidateRule: { schedule: 'unverified' }, code: 'CLASSIFICATION_UNVERIFIED' },
      { name: 'schedule x', candidateRule: { schedule: 'x' }, code: 'SCHEDULE_UNSUPPORTED' },
      { name: 'schedule ndps', candidateRule: { schedule: 'ndps' }, code: 'SCHEDULE_UNSUPPORTED' },
      { name: 'source unverified', sourceRule: { classification_verified: 0 }, code: 'SOURCE_CLASSIFICATION_UNVERIFIED' },
      { name: 'source x', sourceRule: { schedule: 'x' }, code: 'SOURCE_SCHEDULE_UNSUPPORTED' },
      { name: 'schedule mismatch', candidateRule: { schedule: 'h1', prescription_required: 1 }, code: 'SCHEDULE_MISMATCH' },
      { name: 'rx requirement mismatch', candidateRule: { prescription_required: 0 }, code: 'PRESCRIPTION_REQUIREMENT_MISMATCH' },
      { name: 'not exact', comparison: { ...exact, exact: false, mismatches: [{ field: 'releaseType', code: 'RELEASE_TYPE_MISMATCH', label: 'Release characteristics', source: 'Immediate', candidate: 'Extended Release', message: 'x' } as CompositionMismatch] }, code: 'NOT_EXACT_MATCH' },
    ]
    for (const testCase of cases) {
      const blockers = referenceSubstitutionBlockers(product(), product({ id: 'p-cand', ...(testCase.candidate ?? {}) }), rule({ ...(testCase.sourceRule ?? {}) }), rule({ product_id: 'p-cand', ...(testCase.candidateRule ?? {}) }), testCase.comparison ?? exact)
      expect(blockers.map((b) => b.code), testCase.name).toContain(testCase.code)
    }
    // Same product is blocked too.
    expect(referenceSubstitutionBlockers(product(), product(), rule(), rule(), exact).map((b) => b.code)).toContain('SAME_PRODUCT')
  })
})
