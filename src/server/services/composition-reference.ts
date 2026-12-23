/**
 * MD-06 — composition reference lookup with prescriber-authorized Rx substitution.
 *
 * Composition reference search is pharmacist-only (`rx.verify`) and works off the
 * canonical product fields already maintained by MD-01/MD-02:
 *   products.composition_json (ingredient + strength entries), strength,
 *   dosage_form, route, release_type.
 * It never mutates products, prescriptions or stock on a lookup. Exact matches
 * require equivalent active ingredients + per-ingredient strengths + overall
 * strength + route + dosage form + release characteristics. Near matches are
 * shown with their mismatch reasons but are NOT eligible for substitution.
 *
 * Rx substitution workflow (all `rx.verify`):
 *   request -> prescriber approval (documented method/reference/time/notes)
 *           -> pharmacist verification -> sale may dispense the chosen product.
 * The original request and chosen product snapshots are immutable evidence;
 * invoice lines carry `substitution_id` / `substituted_for_product_id`.
 */
import type { Db } from '../db'
import { fromJson, newId, sha256Hex, stableStringify, toJson, withImmediate } from '../db'
import type { ServiceContext } from '../context'
import { assertPermission, businessDate } from '../context'
import { badRequest, conflict, notFound } from '../../shared/errors'
import { writeAudit } from '../audit'
import { getProduct, getRuleForDate, listEligibleLots, type ProductRow, type ProductRuleRow } from './inventory-core'

// ---------------------------------------------------------------------------
// Pure composition matching
// ---------------------------------------------------------------------------

export interface CompositionIngredient {
  ingredient: string
  strength: string | null
}

export interface CompositionSignature {
  ingredients: Array<{ ingredient: string; strength: string }>
  ingredientNames: string[]
  strengthTokens: string[]
  route: string
  dosageForm: string
  releaseType: string
  /** Normalised base unit label (tablet, capsule, strip, …): qty_base is expressed in this unit. */
  baseUnit: string
  key: string
}

export interface CompositionMismatch {
  field: 'ingredients' | 'strength' | 'route' | 'dosageForm' | 'releaseType' | 'baseUnit'
  code:
    | 'COMPOSITION_MISSING'
    | 'INGREDIENT_STRENGTH_MISSING'
    | 'INGREDIENTS_OR_STRENGTH_MISMATCH'
    | 'STRENGTH_MISMATCH'
    | 'ROUTE_MISMATCH'
    | 'DOSAGE_FORM_MISMATCH'
    | 'RELEASE_TYPE_MISMATCH'
    | 'BASE_UNIT_MISMATCH'
  label: string
  source: string
  candidate: string
  message: string
}

export interface CompositionComparison {
  exact: boolean
  near: boolean
  sameIngredientNames: boolean
  matchReasons: string[]
  mismatches: CompositionMismatch[]
}

/** Text normalisation for ingredient names, route, form and release labels (case/punctuation insensitive). */
export function normalizeCompositionText(value: unknown): string {
  return String(value ?? '')
    .replace(/[µμ]/g, 'u')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ')
}

function formatStrengthNumber(value: number): string {
  const fixed = Number(value.toFixed(6))
  return String(fixed)
}

/** Canonicalise one strength token (500 mg == 0.5 g == 500mg; mcg/ug/µg treated as mcg). */
export function canonicalStrengthToken(part: string): string {
  const text = String(part ?? '')
    .replace(/[µμ]/g, 'u')
    .toLowerCase()
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/\s*\.\s*$/, '')
  if (!text) return ''
  const match = /^(\d+(?:\.\d+)?)\s*(mg|mcg|ug|g|ml|%|iu)$/.exec(text)
  if (!match) return text.replace(/\s+/g, '')
  const n = Number(match[1])
  const unit = match[2] === 'ug' ? 'mcg' : match[2]
  if (unit === 'g') return `${formatStrengthNumber(n * 1000)}mg`
  if (unit === 'mcg') return `${formatStrengthNumber(n / 1000)}mg`
  return `${formatStrengthNumber(n)}${unit}`
}

/** Canonical strength tokens, order-insensitive for combination products (e.g. "5 mg / 500 mg"). */
export function canonicalStrengthTokens(value: unknown): string[] {
  const text = String(value ?? '')
    .replace(/[µμ]/g, 'u')
    .toLowerCase()
    .trim()
  if (!text) return []
  return text
    .split(/\s*[/+]\s*/)
    .map((part) => canonicalStrengthToken(part))
    .filter(Boolean)
    .sort()
}

/** Canonical display form of an overall strength (sorted tokens joined with +). */
export function canonicalStrength(value: unknown): string {
  return canonicalStrengthTokens(value).join('+')
}

function parseIngredientString(value: string): CompositionIngredient | null {
  const text = String(value ?? '').trim()
  if (!text) return null
  // "Ingredient A 500 mg", "Ingredient A: 500 mg", "Ingredient A, 500 mg", or combination strengths.
  const strengthExpr = String.raw`(?:\d+(?:\.\d+)?\s*(?:mg|mcg|µg|μg|ug|g|ml|%|iu)(?:\s*[/+]\s*\d+(?:\.\d+)?\s*(?:mg|mcg|µg|μg|ug|g|ml|%|iu))*)`
  const match = new RegExp(`^(.*?)(?:\\s*[:,-]\\s*|\\s+)(${strengthExpr})$`, 'i').exec(text)
  if (match && match[1].trim()) return { ingredient: match[1].trim(), strength: match[2].trim() }
  return { ingredient: text, strength: null }
}

/** Extract active ingredients + strengths from the product composition JSON (objects or strings). */
export function parseCompositionIngredients(raw: unknown): CompositionIngredient[] {
  let entries: unknown[]
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw)
      entries = Array.isArray(parsed) ? parsed : []
    } catch {
      entries = []
    }
  } else {
    entries = Array.isArray(raw) ? raw : []
  }
  const out: CompositionIngredient[] = []
  for (const entry of entries) {
    if (typeof entry === 'string') {
      const parsed = parseIngredientString(entry)
      if (parsed) out.push(parsed)
      continue
    }
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const obj = entry as Record<string, unknown>
    const ingredient = [obj.ingredient, obj.ingredientName, obj.activeIngredient, obj.active_ingredient, obj.substance, obj.name, obj.active]
      .map((value) => (typeof value === 'string' ? value.trim() : ''))
      .find((value) => value !== '')
    if (!ingredient) continue
    const strength = [obj.strength, obj.potency, obj.amount, obj.dose]
      .map((value) => (typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : ''))
      .find((value) => value !== '')
    out.push({ ingredient, strength: strength ?? null })
  }
  return out
}

function signatureFromFields(fields: {
  composition_json?: unknown
  composition?: unknown
  strength?: string | null
  dosage_form?: string | null
  dosageForm?: string | null
  route?: string | null
  release_type?: string | null
  releaseType?: string | null
  base_unit_label?: string | null
  baseUnitLabel?: string | null
}): CompositionSignature {
  const ingredients = parseCompositionIngredients(fields.composition_json ?? fields.composition)
    .map((item) => ({ ingredient: normalizeCompositionText(item.ingredient), strength: canonicalStrength(item.strength) }))
    .filter((item) => item.ingredient !== '')
  const ingredientNames = ingredients.map((item) => item.ingredient).sort()
  const strengthTokens = canonicalStrengthTokens(fields.strength)
  const route = normalizeCompositionText(fields.route)
  const dosageForm = normalizeCompositionText(fields.dosage_form ?? fields.dosageForm)
  const releaseType = normalizeCompositionText(fields.release_type ?? fields.releaseType)
  const baseUnit = normalizeCompositionText(fields.base_unit_label ?? fields.baseUnitLabel)
  // match_key includes the base unit: changing tablet → strip (or omitting it) is
  // a different equivalence class even when composition/strength/etc. match.
  const key = sha256Hex(stableStringify({ ingredients: ingredients.map((item) => `${item.ingredient}|${item.strength}`).sort(), strengthTokens, route, dosageForm, releaseType, baseUnit }))
  return { ingredients, ingredientNames, strengthTokens, route, dosageForm, releaseType, baseUnit, key }
}

/** Signature for a product row (the only fields used by exact-match comparison). */
export function compositionSignature(
  row: Pick<ProductRow, 'composition_json' | 'strength' | 'dosage_form' | 'route' | 'release_type' | 'base_unit_label'>,
): CompositionSignature {
  return signatureFromFields(row)
}

function displayStrength(row: Pick<ProductRow, 'strength'>): string {
  return String(row.strength ?? '').trim()
}

/**
 * Compare a source product with a candidate. Exact requires non-empty
 * ingredient+strength signatures, equal overall strength, route, dosage form
 * and release characteristics. Near matches share the same ingredient names
 * but differ on strength/route/form/release.
 */
export function compareComposition(
  source: Pick<ProductRow, 'composition_json' | 'strength' | 'dosage_form' | 'route' | 'release_type' | 'base_unit_label'>,
  candidate: Pick<ProductRow, 'composition_json' | 'strength' | 'dosage_form' | 'route' | 'release_type' | 'base_unit_label'>,
): CompositionComparison {
  const a = compositionSignature(source)
  const b = compositionSignature(candidate)
  const mismatches: CompositionMismatch[] = []
  const matchReasons: string[] = []
  const missing = a.ingredients.length === 0 || b.ingredients.length === 0
  if (missing) {
    mismatches.push({
      field: 'ingredients',
      code: 'COMPOSITION_MISSING',
      label: 'Active ingredients',
      source: a.ingredients.map((i) => i.ingredient).join(' + ') || 'not recorded',
      candidate: b.ingredients.map((i) => i.ingredient).join(' + ') || 'not recorded',
      message: 'A complete active-ingredient composition is required on both products for an exact reference match.',
    })
  } else {
    // Reviewer-2 #131 finding: both products could omit per-ingredient strengths
    // (e.g. composition strings without ":" strengths) while overall strength
    // matched, producing a false "per-ingredient strengths match" reason. Exact
    // equivalence requires a recorded strength for EVERY active ingredient on
    // both sides; a missing per-ingredient strength is never exact.
    const missingIngredientStrength = a.ingredients.some((i) => !i.strength) || b.ingredients.some((i) => !i.strength)
    const aTokens = a.ingredients.map((i) => `${i.ingredient}|${i.strength}`).sort()
    const bTokens = b.ingredients.map((i) => `${i.ingredient}|${i.strength}`).sort()
    const describe = (list: CompositionSignature['ingredients']) => list.map((i) => `${i.ingredient}${i.strength ? ` ${i.strength}` : ' (strength missing)'}`).join(' + ')
    if (missingIngredientStrength) {
      mismatches.push({
        field: 'ingredients',
        code: 'INGREDIENT_STRENGTH_MISSING',
        label: 'Per-ingredient strengths',
        source: describe(a.ingredients),
        candidate: describe(b.ingredients),
        message: 'Every active ingredient needs a recorded strength on both products for an exact reference match; a missing per-ingredient strength is never exact.',
      })
      if (stableStringify(aTokens) !== stableStringify(bTokens)) {
        mismatches.push({
          field: 'ingredients',
          code: 'INGREDIENTS_OR_STRENGTH_MISMATCH',
          label: 'Active ingredients and per-ingredient strengths',
          source: describe(a.ingredients),
          candidate: describe(b.ingredients),
          message: 'Active ingredients and/or their per-ingredient strengths are not equivalent.',
        })
      }
    } else if (stableStringify(aTokens) === stableStringify(bTokens)) {
      matchReasons.push(`Active ingredients and per-ingredient strengths match exactly (${a.ingredients.map((i) => `${i.ingredient}${i.strength ? ` ${i.strength}` : ''}`).join(' + ')}).`)
    } else {
      mismatches.push({
        field: 'ingredients',
        code: 'INGREDIENTS_OR_STRENGTH_MISMATCH',
        label: 'Active ingredients and per-ingredient strengths',
        source: describe(a.ingredients),
        candidate: describe(b.ingredients),
        message: 'Active ingredients and/or their per-ingredient strengths are not equivalent.',
      })
    }
  }
  if (a.strengthTokens.length === 0 || b.strengthTokens.length === 0) {
    mismatches.push({
      field: 'strength',
      code: 'STRENGTH_MISMATCH',
      label: 'Strength',
      source: displayStrength(source) || 'not recorded',
      candidate: displayStrength(candidate) || 'not recorded',
      message: 'Both products need a recorded strength for an exact match.',
    })
  } else if (stableStringify(a.strengthTokens) === stableStringify(b.strengthTokens)) {
    matchReasons.push(`Overall strength matches (${displayStrength(source)}).`)
  } else {
    mismatches.push({
      field: 'strength',
      code: 'STRENGTH_MISMATCH',
      label: 'Strength',
      source: displayStrength(source),
      candidate: displayStrength(candidate),
      message: `Strength differs: ${displayStrength(source)} vs ${displayStrength(candidate)}.`,
    })
  }
  if (a.route && b.route && a.route === b.route) {
    matchReasons.push(`Route matches (${String(source.route ?? '').trim()}).`)
  } else {
    mismatches.push({
      field: 'route',
      code: 'ROUTE_MISMATCH',
      label: 'Route',
      source: String(source.route ?? '').trim() || 'not recorded',
      candidate: String(candidate.route ?? '').trim() || 'not recorded',
      message: `Route must match (${String(source.route ?? '').trim() || 'not recorded'} vs ${String(candidate.route ?? '').trim() || 'not recorded'}).`,
    })
  }
  if (a.dosageForm && b.dosageForm && a.dosageForm === b.dosageForm) {
    matchReasons.push(`Dosage form matches (${String(source.dosage_form ?? '').trim()}).`)
  } else {
    mismatches.push({
      field: 'dosageForm',
      code: 'DOSAGE_FORM_MISMATCH',
      label: 'Dosage form',
      source: String(source.dosage_form ?? '').trim() || 'not recorded',
      candidate: String(candidate.dosage_form ?? '').trim() || 'not recorded',
      message: `Dosage form must match (${String(source.dosage_form ?? '').trim() || 'not recorded'} vs ${String(candidate.dosage_form ?? '').trim() || 'not recorded'}).`,
    })
  }
  if (a.releaseType && b.releaseType && a.releaseType === b.releaseType) {
    matchReasons.push(`Release characteristics match (${String(source.release_type ?? '').trim()}).`)
  } else {
    mismatches.push({
      field: 'releaseType',
      code: 'RELEASE_TYPE_MISMATCH',
      label: 'Release characteristics',
      source: String(source.release_type ?? '').trim() || 'not recorded',
      candidate: String(candidate.release_type ?? '').trim() || 'not recorded',
      message: `Release characteristics must match (${String(source.release_type ?? '').trim() || 'not recorded'} vs ${String(candidate.release_type ?? '').trim() || 'not recorded'}).`,
    })
  }
  if (a.baseUnit && b.baseUnit && a.baseUnit === b.baseUnit) {
    matchReasons.push(`Base unit matches (${String(source.base_unit_label ?? '').trim()}).`)
  } else {
    mismatches.push({
      field: 'baseUnit',
      code: 'BASE_UNIT_MISMATCH',
      label: 'Base unit',
      source: String(source.base_unit_label ?? '').trim() || 'not recorded',
      candidate: String(candidate.base_unit_label ?? '').trim() || 'not recorded',
      message: `Base unit must match because authorised quantity is in base units (${String(source.base_unit_label ?? '').trim() || 'not recorded'} vs ${String(candidate.base_unit_label ?? '').trim() || 'not recorded'}).`,
    })
  }
  const exact = mismatches.length === 0 && a.ingredients.length > 0
  const sameIngredientNames = a.ingredientNames.length > 0 && stableStringify(a.ingredientNames) === stableStringify(b.ingredientNames)
  return { exact, near: !exact && sameIngredientNames, sameIngredientNames, matchReasons, mismatches }
}

/** Cheap exact-equivalence helper used by the sale substitution gate. */
export function productsCompositionEquivalent(db: Db, storeId: string, originalProductId: string, replacementProductId: string): boolean {
  if (originalProductId === replacementProductId) return false
  try {
    const original = getProduct(db, storeId, originalProductId)
    const replacement = getProduct(db, storeId, replacementProductId)
    return compareComposition(original, replacement).exact
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// Reference lookup (read-only, pharmacist-only)
// ---------------------------------------------------------------------------

export interface ReferenceAvailability {
  saleableQtyBase: number
  lotCount: number
  nearestExpiry: string | null
  mrpFromPaise: number | null
  mrpToPaise: number | null
  mrpPerBaseFromPaise: number | null
  packLabel: string
  packSizeBase: number
}

export interface ReferenceProductView {
  id: string
  skuCode: string
  name: string
  brand: string | null
  genericName: string | null
  composition: CompositionIngredient[]
  compositionKey: string
  strength: string | null
  dosageForm: string | null
  route: string | null
  releaseType: string | null
  packLabel: string
  packSizeBase: number
  baseUnitLabel: string
  manufacturer: string | null
  status: 'active' | 'archived'
  schedule: string | null
  prescriptionRequired: boolean | null
  classificationVerified: boolean
  classificationSource: string | null
}

export interface ReferenceCandidate {
  product: ReferenceProductView
  availability: ReferenceAvailability
  match: {
    exact: boolean
    matchReasons: string[]
    mismatches: CompositionMismatch[]
  }
  substitution: {
    eligible: boolean
    blockers: Array<{ code: string; message: string }>
  }
}

export interface ReferenceSourceOverview {
  product: ReferenceProductView
  availability: ReferenceAvailability
}

export interface CompositionReferenceResult {
  mode: 'product' | 'search'
  businessDate: string
  source?: ReferenceSourceOverview
  exactMatches: ReferenceCandidate[]
  nearMatches: ReferenceCandidate[]
  groups?: Array<{ source: ReferenceSourceOverview; exactMatches: ReferenceCandidate[]; nearMatches: ReferenceCandidate[] }>
  totalSourcesMatched?: number
  rules: {
    exactMatch: string[]
    substitution: string[]
    notes: string[]
  }
  counts: { exact: number; near: number; substitutable: number }
}

export interface ReferenceSearchInput {
  productId?: string
  q?: string
  includeNear?: boolean
  limit?: number
}

function availabilityFor(db: Db, storeId: string, product: ProductRow, businessDateIso: string): ReferenceAvailability {
  const lots = listEligibleLots(db, storeId, product.id, businessDateIso)
  const mrpValues = lots.map((lot) => Number(lot.mrp_paise)).filter((value) => Number.isFinite(value))
  const perBase = lots
    .map((lot) => Math.round(Number(lot.mrp_paise) / Math.max(1, Number(lot.pack_size_base))))
    .filter((value) => Number.isFinite(value))
  return {
    saleableQtyBase: lots.reduce((sum, lot) => sum + Number(lot.saleable), 0),
    lotCount: lots.length,
    nearestExpiry: lots.length > 0 ? lots.map((lot) => lot.expiry_date).sort()[0] : null,
    mrpFromPaise: mrpValues.length > 0 ? Math.min(...mrpValues) : null,
    mrpToPaise: mrpValues.length > 0 ? Math.max(...mrpValues) : null,
    mrpPerBaseFromPaise: perBase.length > 0 ? Math.min(...perBase) : null,
    packLabel: product.pack_label,
    packSizeBase: product.pack_size_base,
  }
}

function productView(row: ProductRow, rule: ProductRuleRow | null): ReferenceProductView {
  const sig = compositionSignature(row)
  return {
    id: row.id,
    skuCode: row.sku_code,
    name: row.name,
    brand: row.brand,
    genericName: row.generic_name,
    composition: parseCompositionIngredients(row.composition_json),
    compositionKey: sig.key,
    strength: row.strength,
    dosageForm: row.dosage_form,
    route: row.route,
    releaseType: row.release_type,
    packLabel: row.pack_label,
    packSizeBase: row.pack_size_base,
    baseUnitLabel: row.base_unit_label,
    manufacturer: row.manufacturer,
    status: row.status,
    schedule: rule?.schedule ?? null,
    prescriptionRequired: rule ? Boolean(rule.prescription_required) : null,
    classificationVerified: Boolean(rule && rule.classification_verified && rule.schedule !== 'unverified'),
    classificationSource: rule?.source ?? null,
  }
}

/** Reasons a matching product cannot be used as an Rx replacement on this prescription. Empty = permitted. */
export function referenceSubstitutionBlockers(
  sourceRow: ProductRow,
  candidateRow: ProductRow,
  sourceRule: ProductRuleRow | null,
  candidateRule: ProductRuleRow | null,
  comparison: CompositionComparison,
): Array<{ code: string; message: string }> {
  const blockers: Array<{ code: string; message: string }> = []
  if (candidateRow.status !== 'active') blockers.push({ code: 'ARCHIVED', message: 'The reference product is archived and cannot be dispensed.' })
  if (!candidateRule || candidateRule.schedule === 'unverified' || !candidateRule.classification_verified) {
    blockers.push({ code: 'CLASSIFICATION_UNVERIFIED', message: 'The reference product classification has not been verified.' })
  }
  if (candidateRule && (candidateRule.schedule === 'x' || candidateRule.schedule === 'ndps')) {
    blockers.push({ code: 'SCHEDULE_UNSUPPORTED', message: `Schedule ${candidateRule.schedule.toUpperCase()} products cannot be substituted in this POC.` })
  }
  if (!sourceRule || sourceRule.schedule === 'unverified' || !sourceRule.classification_verified) {
    blockers.push({ code: 'SOURCE_CLASSIFICATION_UNVERIFIED', message: 'The prescribed product classification has not been verified.' })
  }
  if (sourceRule && (sourceRule.schedule === 'x' || sourceRule.schedule === 'ndps')) {
    blockers.push({ code: 'SOURCE_SCHEDULE_UNSUPPORTED', message: `The prescribed product is Schedule ${sourceRule.schedule.toUpperCase()} and substitution is not permitted in this POC.` })
  }
  if (sourceRule && candidateRule && sourceRule.schedule !== candidateRule.schedule) {
    blockers.push({ code: 'SCHEDULE_MISMATCH', message: `Schedule must be preserved (${sourceRule.schedule.toUpperCase()} → ${candidateRule.schedule.toUpperCase()} is not permitted).` })
  }
  if (sourceRule && candidateRule && Boolean(sourceRule.prescription_required) !== Boolean(candidateRule.prescription_required)) {
    blockers.push({ code: 'PRESCRIPTION_REQUIREMENT_MISMATCH', message: 'The replacement must preserve the prescription-required classification.' })
  }
  // Reviewer-2 #131 finding: authorized quantity is in base units (qty_base).
  // An exact composition match whose base unit differs (e.g. tablet vs strip)
  // would let 1 strip consume 1 tablet of authorization. Require the same base
  // unit label (both recorded, normalised) for a permitted replacement.
  const sourceBaseUnit = normalizeCompositionText(sourceRow.base_unit_label)
  const candidateBaseUnit = normalizeCompositionText(candidateRow.base_unit_label)
  if (!sourceBaseUnit || !candidateBaseUnit || sourceBaseUnit !== candidateBaseUnit) {
    blockers.push({
      code: 'BASE_UNIT_MISMATCH',
      message: `The replacement must preserve the base unit used for authorised quantity (${String(sourceRow.base_unit_label ?? '').trim() || 'not recorded'} → ${String(candidateRow.base_unit_label ?? '').trim() || 'not recorded'} is not permitted).`,
    })
  }
  if (!comparison.exact) blockers.push({ code: 'NOT_EXACT_MATCH', message: 'The replacement is not an exact composition reference match.' })
  if (candidateRow.id === sourceRow.id) blockers.push({ code: 'SAME_PRODUCT', message: 'Choose a different product for a substitution.' })
  return blockers
}

function candidateView(
  db: Db,
  storeId: string,
  sourceRow: ProductRow,
  sourceRule: ProductRuleRow | null,
  candidateRow: ProductRow,
  candidateRule: ProductRuleRow | null,
  businessDateIso: string,
  comparison: CompositionComparison,
): ReferenceCandidate {
  const blockers = referenceSubstitutionBlockers(sourceRow, candidateRow, sourceRule, candidateRule, comparison)
  return {
    product: productView(candidateRow, candidateRule),
    availability: availabilityFor(db, storeId, candidateRow, businessDateIso),
    match: { exact: comparison.exact, matchReasons: comparison.matchReasons, mismatches: comparison.mismatches },
    substitution: { eligible: comparison.exact && blockers.length === 0, blockers },
  }
}

function productReferenceOverview(db: Db, storeId: string, row: ProductRow, rule: ProductRuleRow | null, businessDateIso: string): ReferenceSourceOverview {
  return { product: productView(row, rule), availability: availabilityFor(db, storeId, row, businessDateIso) }
}

function evaluateCandidateSet(
  db: Db,
  storeId: string,
  sourceRow: ProductRow,
  sourceRule: ProductRuleRow | null,
  rows: ProductRow[],
  rules: Map<string, ProductRuleRow | null>,
  businessDateIso: string,
  includeNear: boolean,
): { exactMatches: ReferenceCandidate[]; nearMatches: ReferenceCandidate[] } {
  const exact: ReferenceCandidate[] = []
  const near: ReferenceCandidate[] = []
  for (const row of rows) {
    if (row.id === sourceRow.id) continue
    const comparison = compareComposition(sourceRow, row)
    if (!comparison.exact && !(includeNear && comparison.near)) continue
    const candidate = candidateView(db, storeId, sourceRow, sourceRule, row, rules.get(row.id) ?? null, businessDateIso, comparison)
    if (comparison.exact) exact.push(candidate)
    else near.push(candidate)
  }
  exact.sort((a, b) => Number(b.substitution.eligible) - Number(a.substitution.eligible) || Number(b.availability.saleableQtyBase > 0) - Number(a.availability.saleableQtyBase > 0) || a.product.name.localeCompare(b.product.name))
  near.sort((a, b) => a.match.mismatches.length - b.match.mismatches.length || a.product.name.localeCompare(b.product.name))
  return { exactMatches: exact, nearMatches: near }
}

const REFERENCE_RULES = {
  exactMatch: [
    'Exact reference matches require equivalent active ingredients and per-ingredient strengths, overall strength, route, dosage form, release characteristics and base unit (tablet/capsule/strip/…). Every ingredient strength must be recorded on both sides; qty_base is only comparable within the same base unit.',
    'Ingredient names are compared case/punctuation-insensitively; strengths are canonicalised (e.g. 500 mg == 0.5 g) and combinations are order-insensitive.',
    'Different strength, route, dosage form, release characteristics or base unit never appear in exactMatches — they may appear in nearMatches with the mismatch reasons.',
  ],
  substitution: [
    'Only exact matches can be requested for an Rx substitution; near matches are reference-only and are never eligible.',
    'The replacement must be active, have verified classification, preserve schedule and prescription-required status, and not be Schedule X/NDPS.',
    'A substitution additionally requires documented prescriber approval (method, reference, approval time) and separate pharmacist verification before it can be dispensed.',
  ],
  notes: [
    'Reference lookup is pharmacist-only (rx.verify); it never swaps the prescription product automatically and never changes stock or prices.',
    'Availability counts eligible saleable base units from the normal FEFO/recall/expiry/cold-chain-aware pool; price shows the saleable-lot MRP range and a derived MRP per base unit.',
  ],
}

function clampLimit(value: number | undefined, fallback: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  return Math.min(Math.max(Math.trunc(value), 1), max)
}

/** GET /api/composition-reference/search?productId=... or ?q=... — pharmacist-only, read-only reference lookup. */
export function searchCompositionReferences(ctx: ServiceContext, input: ReferenceSearchInput): CompositionReferenceResult {
  assertPermission(ctx, 'rx.verify')
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const bd = businessDate(ctx)
  const includeNear = input.includeNear !== false
  const base = { businessDate: bd, rules: REFERENCE_RULES }
  if (input.productId) {
    const sourceRow = getProduct(db, storeId, input.productId)
    const sourceRule = getRuleForDate(db, storeId, sourceRow.id, bd)
    const rows = db.prepare('SELECT * FROM products WHERE store_id = ? ORDER BY name, id').all(storeId) as unknown as ProductRow[]
    const rules = new Map<string, ProductRuleRow | null>()
    for (const row of rows) rules.set(row.id, getRuleForDate(db, storeId, row.id, bd))
    const { exactMatches, nearMatches } = evaluateCandidateSet(db, storeId, sourceRow, sourceRule, rows, rules, bd, includeNear)
    return {
      ...base,
      mode: 'product',
      source: productReferenceOverview(db, storeId, sourceRow, sourceRule, bd),
      exactMatches,
      nearMatches,
      counts: { exact: exactMatches.length, near: nearMatches.length, substitutable: exactMatches.filter((m) => m.substitution.eligible).length },
    }
  }
  const query = String(input.q ?? '').trim()
  if (query.length < 2) throw badRequest('VALIDATION_ERROR', 'Provide productId or a search query of at least 2 characters')
  const like = `%${query.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`
  const limit = clampLimit(input.limit, 10, 25)
  const matchedRows = db
    .prepare(
      `SELECT * FROM products WHERE store_id = ?
         AND (name LIKE ? ESCAPE '\\' OR sku_code LIKE ? ESCAPE '\\' OR COALESCE(generic_name,'') LIKE ? ESCAPE '\\' OR lower(composition_json) LIKE ? ESCAPE '\\')
       ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, name, id LIMIT ?`,
    )
    .all(storeId, like, like, like, like, limit * 3) as unknown as ProductRow[]
  const seenKeys = new Set<string>()
  const groups: Array<{ source: ReferenceSourceOverview; exactMatches: ReferenceCandidate[]; nearMatches: ReferenceCandidate[] }> = []
  let exactTotal = 0
  let nearTotal = 0
  let substitutableTotal = 0
  const allRows = db.prepare('SELECT * FROM products WHERE store_id = ? ORDER BY name, id').all(storeId) as unknown as ProductRow[]
  const allRules = new Map<string, ProductRuleRow | null>()
  for (const row of allRows) allRules.set(row.id, getRuleForDate(db, storeId, row.id, bd))
  for (const sourceRow of matchedRows) {
    const sourceRule = allRules.get(sourceRow.id) ?? null
    const sourceSig = compositionSignature(sourceRow)
    const dedupeKey = sourceSig.ingredients.length > 0 ? sourceSig.key : `product:${sourceRow.id}`
    if (seenKeys.has(dedupeKey)) continue
    seenKeys.add(dedupeKey)
    const { exactMatches, nearMatches } = evaluateCandidateSet(db, storeId, sourceRow, sourceRule, allRows, allRules, bd, includeNear)
    groups.push({ source: productReferenceOverview(db, storeId, sourceRow, sourceRule, bd), exactMatches, nearMatches })
    exactTotal += exactMatches.length
    nearTotal += nearMatches.length
    substitutableTotal += exactMatches.filter((m) => m.substitution.eligible).length
    if (groups.length >= limit) break
  }
  return {
    ...base,
    mode: 'search',
    groups,
    exactMatches: [],
    nearMatches: [],
    totalSourcesMatched: matchedRows.length,
    counts: { exact: exactTotal, near: nearTotal, substitutable: substitutableTotal },
  }
}

// ---------------------------------------------------------------------------
// Rx substitution workflow
// ---------------------------------------------------------------------------

export const PRESCRIBER_APPROVAL_METHODS = ['phone', 'whatsapp', 'sms', 'email', 'in_person', 'written', 'other'] as const
export type PrescriberApprovalMethod = (typeof PRESCRIBER_APPROVAL_METHODS)[number]

export interface RxSubstitutionRow {
  id: string
  store_id: string
  prescription_id: string
  prescription_line_id: string
  original_product_id: string
  replacement_product_id: string
  status: 'requested' | 'prescriber_approved' | 'verified' | 'rejected' | 'cancelled'
  reason: string | null
  match_key: string
  match_basis_json: string
  original_product_snapshot_json: string
  replacement_product_snapshot_json: string
  requested_by: string
  requested_at: string
  prescriber_approval_method: string | null
  prescriber_approval_reference: string | null
  prescriber_approval_at: string | null
  prescriber_approval_notes: string | null
  prescriber_approval_recorded_by: string | null
  prescriber_approval_recorded_at: string | null
  verified_by: string | null
  verified_at: string | null
  verification_note: string | null
  rejected_by: string | null
  rejected_at: string | null
  rejection_reason: string | null
  created_at: string
  updated_at: string
}

interface PrescriptionMiniRow {
  id: string
  reference: string | null
  rx_date: string
  prescriber_name: string
  prescriber_reg_no: string | null
  status: string
}

interface PrescriptionLineMiniRow {
  id: string
  prescription_id: string
  product_id: string
  match_status: string
  verified_at: string | null
  authorized_qty_base: number
  fulfilled_qty_base: number
  refills_allowed: number
  refills_used: number
}

export interface RxSubstitutionView {
  id: string
  status: RxSubstitutionRow['status']
  prescription: { id: string; reference: string | null; rxDate: string; prescriberName: string; prescriberRegNo: string | null; status: string }
  prescriptionLineId: string
  originalProductId: string
  replacementProductId: string
  originalProduct: Record<string, any>
  replacementProduct: Record<string, any>
  reason: string | null
  matchKey: string
  matchBasis: { reasons: string[]; sourceKey: string | null; replacementKey: string | null }
  requestedBy: string
  requestedByName: string | null
  requestedAt: string
  prescriberApproval: {
    method: string
    reference: string
    approvedAt: string
    notes: string | null
    recordedBy: string | null
    recordedByName: string | null
    recordedAt: string | null
  } | null
  verification: { verifiedBy: string | null; verifiedByName: string | null; verifiedAt: string | null; note: string | null } | null
  rejection: { rejectedBy: string | null; rejectedByName: string | null; rejectedAt: string | null; reason: string | null } | null
  dispenses: Array<{ saleId: string; saleLineId: string; invoiceNo: string; saleStatus: string; businessDate: string | null; qtyBase: number; createdAt: string }>
  createdAt: string
  updatedAt: string
  nextStep: 'record_prescriber_approval' | 'pharmacist_verify' | 'dispense' | 'none'
}

function userDisplayName(db: Db, userId: string | null): string | null {
  if (!userId) return null
  const row = db.prepare('SELECT display_name FROM users WHERE id = ?').get(userId) as { display_name: string } | undefined
  return row?.display_name ?? null
}

function loadRxRow(db: Db, storeId: string, id: string): RxSubstitutionRow {
  const row = db.prepare('SELECT * FROM rx_substitutions WHERE id = ? AND store_id = ?').get(id, storeId) as RxSubstitutionRow | undefined
  if (!row) throw notFound('Rx substitution')
  return row
}

function prescriptionMini(db: Db, storeId: string, id: string): PrescriptionMiniRow {
  const row = db.prepare('SELECT id, reference, rx_date, prescriber_name, prescriber_reg_no, status FROM prescriptions WHERE id = ? AND store_id = ?').get(id, storeId) as PrescriptionMiniRow | undefined
  if (!row) throw notFound('Prescription')
  return row
}

function productSnapshot(db: Db, storeId: string, row: ProductRow, rule: ProductRuleRow | null, bd: string): Record<string, any> {
  return {
    ...productView(row, rule),
    availabilityAtRequest: availabilityFor(db, storeId, row, bd),
  }
}

export function mapRxSubstitutionView(db: Db, storeId: string, row: RxSubstitutionRow): RxSubstitutionView {
  const rx = prescriptionMini(db, storeId, row.prescription_id)
  const dispenseRows = db
    .prepare(
      `SELECT sl.id AS saleLineId, sl.sale_id AS saleId, sl.qty_base AS qtyBase, sl.created_at AS createdAt, s.invoice_no AS invoiceNo, s.status AS saleStatus, s.business_date AS businessDate
       FROM sale_lines sl JOIN sales s ON s.id = sl.sale_id
       WHERE s.store_id = ? AND sl.substitution_id = ? ORDER BY sl.created_at, sl.rowid`,
    )
    .all(storeId, row.id) as Array<{ saleLineId: string; saleId: string; qtyBase: number; createdAt: string; invoiceNo: string; saleStatus: string; businessDate: string | null }>
  const basis = fromJson<{ reasons?: string[]; sourceKey?: string | null; replacementKey?: string | null } | null>(row.match_basis_json, null)
  const approval =
    row.prescriber_approval_method && row.prescriber_approval_reference && row.prescriber_approval_at
      ? {
          method: row.prescriber_approval_method,
          reference: row.prescriber_approval_reference,
          approvedAt: row.prescriber_approval_at,
          notes: row.prescriber_approval_notes,
          recordedBy: row.prescriber_approval_recorded_by,
          recordedByName: userDisplayName(db, row.prescriber_approval_recorded_by),
          recordedAt: row.prescriber_approval_recorded_at,
        }
      : null
  const verification = row.verified_at
    ? {
        verifiedBy: row.verified_by,
        verifiedByName: userDisplayName(db, row.verified_by),
        verifiedAt: row.verified_at,
        note: row.verification_note,
      }
    : null
  const rejection = row.rejected_at
    ? {
        rejectedBy: row.rejected_by,
        rejectedByName: userDisplayName(db, row.rejected_by),
        rejectedAt: row.rejected_at,
        reason: row.rejection_reason,
      }
    : null
  return {
    id: row.id,
    status: row.status,
    prescription: { id: rx.id, reference: rx.reference, rxDate: rx.rx_date, prescriberName: rx.prescriber_name, prescriberRegNo: rx.prescriber_reg_no, status: rx.status },
    prescriptionLineId: row.prescription_line_id,
    originalProductId: row.original_product_id,
    replacementProductId: row.replacement_product_id,
    originalProduct: fromJson<Record<string, any>>(row.original_product_snapshot_json, {}),
    replacementProduct: fromJson<Record<string, any>>(row.replacement_product_snapshot_json, {}),
    reason: row.reason,
    matchKey: row.match_key,
    matchBasis: { reasons: basis?.reasons ?? [], sourceKey: basis?.sourceKey ?? null, replacementKey: basis?.replacementKey ?? null },
    requestedBy: row.requested_by,
    requestedByName: userDisplayName(db, row.requested_by),
    requestedAt: row.requested_at,
    prescriberApproval: approval,
    verification,
    rejection,
    dispenses: dispenseRows,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    nextStep: row.status === 'requested' ? 'record_prescriber_approval' : row.status === 'prescriber_approved' ? 'pharmacist_verify' : row.status === 'verified' ? 'dispense' : 'none',
  }
}

export function listSubstitutionsForPrescription(db: Db, storeId: string, prescriptionId: string): RxSubstitutionView[] {
  const rows = db.prepare('SELECT * FROM rx_substitutions WHERE store_id = ? AND prescription_id = ? ORDER BY created_at, rowid').all(storeId, prescriptionId) as unknown as RxSubstitutionRow[]
  return rows.map((row) => mapRxSubstitutionView(db, storeId, row))
}

export interface CreateRxSubstitutionInput {
  prescriptionId: string
  prescriptionLineId: string
  replacementProductId: string
  reason?: string | null
}

function validateReplacementNow(db: Db, storeId: string, originalProductId: string, replacementProductId: string, bd: string): { source: ProductRow; replacement: ProductRow; comparison: CompositionComparison; blockers: Array<{ code: string; message: string }>; sourceRule: ProductRuleRow | null; replacementRule: ProductRuleRow | null } {
  const source = getProduct(db, storeId, originalProductId)
  const replacement = getProduct(db, storeId, replacementProductId)
  const sourceRule = getRuleForDate(db, storeId, source.id, bd)
  const replacementRule = getRuleForDate(db, storeId, replacement.id, bd)
  const comparison = compareComposition(source, replacement)
  const blockers = referenceSubstitutionBlockers(source, replacement, sourceRule, replacementRule, comparison)
  return { source, replacement, comparison, blockers, sourceRule, replacementRule }
}

/** POST /api/composition-reference/substitutions — pharmacist creates a documented Rx replacement request. */
export function createRxSubstitution(ctx: ServiceContext, input: CreateRxSubstitutionInput): RxSubstitutionView {
  assertPermission(ctx, 'rx.verify')
  return withImmediate(ctx.db, () => {
    const db = ctx.db
    const storeId = ctx.actor.storeId
    const bd = businessDate(ctx)
    const now = ctx.now()
    const nowStr = now.toISOString()
    const rx = prescriptionMini(db, storeId, input.prescriptionId)
    if (rx.status === 'rejected') throw conflict('RX_REJECTED', 'A rejected prescription cannot have a substitution request', { prescriptionId: rx.id })
    if (rx.status === 'fulfilled') throw conflict('RX_ALREADY_FULFILLED', 'This prescription has been fully dispensed; no substitution can be requested', { prescriptionId: rx.id })
    const line = db.prepare('SELECT * FROM prescription_lines WHERE id = ? AND prescription_id = ?').get(input.prescriptionLineId, rx.id) as PrescriptionLineMiniRow | undefined
    if (!line) throw notFound('Prescription line')
    if (line.match_status !== 'matched') throw conflict('RX_LINE_NOT_MATCHED', 'Only a matched prescription line can be considered for substitution', { prescriptionId: rx.id, prescriptionLineId: line.id, matchStatus: line.match_status })
    if (line.verified_at && line.fulfilled_qty_base >= line.authorized_qty_base * (1 + line.refills_allowed)) {
      throw conflict('RX_ALREADY_FULFILLED', 'The prescription line has no remaining authorized quantity', { prescriptionId: rx.id, prescriptionLineId: line.id })
    }
    if (input.replacementProductId === line.product_id) throw badRequest('SAME_PRODUCT', 'The replacement product must be different from the prescribed product', { productId: line.product_id })
    const { source, replacement, comparison, blockers, sourceRule, replacementRule } = validateReplacementNow(db, storeId, line.product_id, input.replacementProductId, bd)
    if (!comparison.exact) {
      throw conflict('COMPOSITION_NOT_EQUIVALENT', 'The chosen replacement is not an exact composition reference match for the prescribed product (ingredients, per-ingredient strengths, strength, route, form and release characteristics must all match)', { sourceProductId: source.id, replacementProductId: replacement.id, mismatches: comparison.mismatches })
    }
    if (blockers.length > 0) {
      throw conflict('REPLACEMENT_NOT_PERMITTED', 'The chosen reference product cannot be used as an Rx substitution', { sourceProductId: source.id, replacementProductId: replacement.id, blockers })
    }
    const active = db
      .prepare("SELECT id, status FROM rx_substitutions WHERE store_id = ? AND prescription_line_id = ? AND replacement_product_id = ? AND status IN ('requested','prescriber_approved','verified') LIMIT 1")
      .get(storeId, line.id, replacement.id) as { id: string; status: string } | undefined
    if (active) throw conflict('SUBSTITUTION_EXISTS', `An active substitution request already exists for this prescription line and replacement (${active.status}); continue that request instead of creating a duplicate`, { substitutionId: active.id, status: active.status })
    const sourceSig = compositionSignature(source)
    const replacementSig = compositionSignature(replacement)
    const id = newId()
    const reason = String(input.reason ?? '').trim() || null
    db.prepare(
      `INSERT INTO rx_substitutions(id, store_id, prescription_id, prescription_line_id, original_product_id, replacement_product_id, status, reason, match_key, match_basis_json,
         original_product_snapshot_json, replacement_product_snapshot_json, requested_by, requested_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'requested', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      storeId,
      rx.id,
      line.id,
      source.id,
      replacement.id,
      reason,
      sourceSig.key,
      toJson({ reasons: comparison.matchReasons, sourceKey: sourceSig.key, replacementKey: replacementSig.key }),
      toJson(productSnapshot(db, storeId, source, sourceRule, bd)),
      toJson(productSnapshot(db, storeId, replacement, replacementRule, bd)),
      ctx.actor.userId,
      nowStr,
      nowStr,
      nowStr,
    )
    writeAudit(db, {
      storeId,
      actorUserId: ctx.actor.userId,
      action: 'rx_substitution.requested',
      entityType: 'rx_substitution',
      entityId: id,
      after: {
        prescriptionId: rx.id,
        prescriptionLineId: line.id,
        originalProductId: source.id,
        replacementProductId: replacement.id,
        reason,
        matchKey: sourceSig.key,
        matchReasons: comparison.matchReasons,
        originalProduct: { skuCode: source.sku_code, name: source.name, strength: source.strength, dosageForm: source.dosage_form, route: source.route, releaseType: source.release_type, schedule: sourceRule?.schedule ?? null },
        replacementProduct: { skuCode: replacement.sku_code, name: replacement.name, strength: replacement.strength, dosageForm: replacement.dosage_form, route: replacement.route, releaseType: replacement.release_type, schedule: replacementRule?.schedule ?? null },
      },
      now,
    })
    return mapRxSubstitutionView(db, storeId, loadRxRow(db, storeId, id))
  })
}

export function getRxSubstitution(ctx: ServiceContext, id: string): RxSubstitutionView {
  assertPermission(ctx, 'rx.verify')
  return mapRxSubstitutionView(ctx.db, ctx.actor.storeId, loadRxRow(ctx.db, ctx.actor.storeId, id))
}

export interface RxSubstitutionListQuery {
  prescriptionId?: string
  status?: string
  limit?: number
  offset?: number
}

export function listRxSubstitutions(ctx: ServiceContext, query: RxSubstitutionListQuery = {}): { items: RxSubstitutionView[]; total: number; limit: number; offset: number } {
  assertPermission(ctx, 'rx.verify')
  const where = ['store_id = ?']
  const params: unknown[] = [ctx.actor.storeId]
  if (query.prescriptionId) {
    where.push('prescription_id = ?')
    params.push(query.prescriptionId)
  }
  if (query.status) {
    if (!['requested', 'prescriber_approved', 'verified', 'rejected', 'cancelled'].includes(query.status)) throw badRequest('VALIDATION_ERROR', 'status must be requested, prescriber_approved, verified, rejected or cancelled')
    where.push('status = ?')
    params.push(query.status)
  }
  const whereSql = where.join(' AND ')
  const total = Number((ctx.db.prepare(`SELECT COUNT(*) AS c FROM rx_substitutions WHERE ${whereSql}`).get(...(params as never[])) as { c: number }).c)
  const rawLimit = Number(query.limit ?? 50)
  const rawOffset = Number(query.offset ?? 0)
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), 200) : 50
  const offset = Number.isFinite(rawOffset) ? Math.max(Math.trunc(rawOffset), 0) : 0
  const rows = ctx.db.prepare(`SELECT * FROM rx_substitutions WHERE ${whereSql} ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`).all(...(params as never[]), limit, offset) as unknown as RxSubstitutionRow[]
  return { items: rows.map((row) => mapRxSubstitutionView(ctx.db, ctx.actor.storeId, row)), total, limit, offset }
}

export interface PrescriberApprovalInput {
  method: PrescriberApprovalMethod
  reference: string
  approvedAt: string
  notes?: string | null
}

function parseApprovalTime(value: string): Date {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) throw badRequest('INVALID_APPROVAL_TIME', 'approvedAt must be a valid ISO date/time', { approvedAt: value })
  return date
}

function assertApprovalWindow(date: Date, rxDate: string, now: Date): void {
  if (date.getTime() > now.getTime() + 5 * 60 * 1000) {
    throw badRequest('APPROVAL_IN_FUTURE', 'Prescriber approval time cannot be in the future', { approvedAt: date.toISOString() })
  }
  if (date.toISOString().slice(0, 10) < rxDate) {
    throw badRequest('APPROVAL_BEFORE_RX', 'Prescriber approval time cannot be before the prescription date', { approvedAt: date.toISOString(), rxDate })
  }
}

/** POST /api/composition-reference/substitutions/:id/prescriber-approval — document how/when the prescriber approved. */
export function recordPrescriberApproval(ctx: ServiceContext, id: string, input: PrescriberApprovalInput): RxSubstitutionView {
  assertPermission(ctx, 'rx.verify')
  return withImmediate(ctx.db, () => {
    const db = ctx.db
    const storeId = ctx.actor.storeId
    const now = ctx.now()
    const nowStr = now.toISOString()
    const row = loadRxRow(db, storeId, id)
    const rx = prescriptionMini(db, storeId, row.prescription_id)
    const method = String(input.method ?? '').trim() as PrescriberApprovalMethod
    if (!PRESCRIBER_APPROVAL_METHODS.includes(method)) throw badRequest('INVALID_APPROVAL_METHOD', 'Choose a documented prescriber approval method', { allowed: PRESCRIBER_APPROVAL_METHODS })
    const reference = String(input.reference ?? '').trim()
    if (!reference) throw badRequest('VALIDATION_ERROR', 'A prescriber approval reference (call log / message / written note) is required', { field: 'reference' })
    if (reference.length > 160) throw badRequest('VALIDATION_ERROR', 'Prescriber approval reference must be at most 160 characters')
    const notes = String(input.notes ?? '').trim().slice(0, 500) || null
    const approvedAtDate = parseApprovalTime(String(input.approvedAt ?? ''))
    assertApprovalWindow(approvedAtDate, rx.rx_date, now)
    const approvedAt = approvedAtDate.toISOString()
    if (row.status === 'verified') {
      if (row.prescriber_approval_method === method && row.prescriber_approval_reference === reference && row.prescriber_approval_at === approvedAt && row.prescriber_approval_notes === notes) {
        return mapRxSubstitutionView(db, storeId, row)
      }
      throw conflict('RX_SUBSTITUTION_STATE', 'This substitution is already verified; prescriber approval evidence is immutable', { substitutionId: id, status: row.status })
    }
    if (row.status === 'prescriber_approved') {
      if (row.prescriber_approval_method === method && row.prescriber_approval_reference === reference && row.prescriber_approval_at === approvedAt && row.prescriber_approval_notes === notes) {
        return mapRxSubstitutionView(db, storeId, row)
      }
      throw conflict('RX_SUBSTITUTION_STATE', 'Prescriber approval has already been recorded; reject and re-request if the evidence was wrong', { substitutionId: id, status: row.status })
    }
    if (row.status !== 'requested') throw conflict('RX_SUBSTITUTION_STATE', `Prescriber approval can only be recorded for a requested substitution (this one is ${row.status})`, { substitutionId: id, status: row.status })
    if (row.replacement_product_id === row.original_product_id) throw conflict('SAME_PRODUCT', 'The replacement product must differ from the prescribed product')
    const { comparison, blockers } = validateReplacementNow(db, storeId, row.original_product_id, row.replacement_product_id, businessDate(ctx))
    if (!comparison.exact) {
      throw conflict('COMPOSITION_NOT_EQUIVALENT', 'The chosen replacement is no longer an exact composition reference match for the prescribed product', { substitutionId: id, sourceProductId: row.original_product_id, replacementProductId: row.replacement_product_id, mismatches: comparison.mismatches })
    }
    if (blockers.length > 0) throw conflict('REPLACEMENT_NOT_PERMITTED', 'The chosen reference product can no longer be used as an Rx substitution', { substitutionId: id, blockers })
    const updated = db
      .prepare(
        `UPDATE rx_substitutions SET status = 'prescriber_approved', prescriber_approval_method = ?, prescriber_approval_reference = ?, prescriber_approval_at = ?, prescriber_approval_notes = ?,
           prescriber_approval_recorded_by = ?, prescriber_approval_recorded_at = ?, updated_at = ? WHERE id = ? AND store_id = ? AND status = 'requested'`,
      )
      .run(method, reference, approvedAt, notes, ctx.actor.userId, nowStr, nowStr, id, storeId)
    if (Number(updated.changes ?? 0) !== 1) throw conflict('RX_SUBSTITUTION_STATE', 'The substitution changed while recording prescriber approval; refresh and retry', { substitutionId: id })
    writeAudit(db, {
      storeId,
      actorUserId: ctx.actor.userId,
      action: 'rx_substitution.prescriber_approved',
      entityType: 'rx_substitution',
      entityId: id,
      before: { status: 'requested', prescriberApproval: null },
      after: { status: 'prescriber_approved', prescriberApproval: { method, reference, approvedAt, notes, recordedBy: ctx.actor.userId, recordedAt: nowStr, prescriberName: rx.prescriber_name, prescriptionId: rx.id, originalProductId: row.original_product_id, replacementProductId: row.replacement_product_id } },
      now,
    })
    return mapRxSubstitutionView(db, storeId, loadRxRow(db, storeId, id))
  })
}

export interface VerifySubstitutionInput {
  note?: string | null
}

/** POST /api/composition-reference/substitutions/:id/verify — pharmacist verification of the replacement. */
export function verifyRxSubstitution(ctx: ServiceContext, id: string, input: VerifySubstitutionInput = {}): RxSubstitutionView {
  assertPermission(ctx, 'rx.verify')
  return withImmediate(ctx.db, () => {
    const db = ctx.db
    const storeId = ctx.actor.storeId
    const now = ctx.now()
    const nowStr = now.toISOString()
    const row = loadRxRow(db, storeId, id)
    if (row.status === 'verified') return mapRxSubstitutionView(db, storeId, row)
    if (row.status !== 'prescriber_approved') {
      throw conflict('RX_SUBSTITUTION_STATE', row.status === 'requested' ? 'Documented prescriber approval is required before pharmacist verification' : `A ${row.status} substitution cannot be verified`, { substitutionId: id, status: row.status, required: row.status === 'requested' ? 'prescriber_approval' : null })
    }
    if (!row.prescriber_approval_method || !row.prescriber_approval_reference || !row.prescriber_approval_at) {
      throw conflict('RX_SUBSTITUTION_STATE', 'Documented prescriber approval is missing; record it before pharmacist verification', { substitutionId: id })
    }
    // Approval chronology: documented prescriber approval must be at or before
    // the pharmacist's verification (and the capture path already refuses >5min
    // future / pre-Rx times). A stale/tampered future approval cannot be verified.
    const approvalTime = new Date(row.prescriber_approval_at).getTime()
    if (!Number.isFinite(approvalTime) || approvalTime > now.getTime()) {
      throw conflict('APPROVAL_AFTER_VERIFICATION', 'Documented prescriber approval time must not be later than the pharmacist verification time', {
        substitutionId: id,
        approvedAt: row.prescriber_approval_at,
        verifiedAt: nowStr,
      })
    }
    const rx = prescriptionMini(db, storeId, row.prescription_id)
    const line = db.prepare('SELECT * FROM prescription_lines WHERE id = ? AND prescription_id = ?').get(row.prescription_line_id, row.prescription_id) as PrescriptionLineMiniRow | undefined
    if (!line || line.product_id !== row.original_product_id) throw conflict('RX_SUBSTITUTION_STALE', 'The prescription line no longer references the original product for this substitution', { substitutionId: id })
    if (line.match_status !== 'matched') throw conflict('RX_LINE_NOT_MATCHED', 'The prescription line is no longer matched; correct it before verifying the substitution', { substitutionId: id, prescriptionLineId: line.id })
    if (rx.status === 'rejected' || rx.status === 'fulfilled') throw conflict(rx.status === 'rejected' ? 'RX_REJECTED' : 'RX_ALREADY_FULFILLED', `The prescription is ${rx.status}; the substitution cannot be verified`, { substitutionId: id, prescriptionId: rx.id })
    const { comparison, blockers } = validateReplacementNow(db, storeId, row.original_product_id, row.replacement_product_id, businessDate(ctx))
    if (!comparison.exact) {
      throw conflict('COMPOSITION_NOT_EQUIVALENT', 'The chosen replacement is no longer an exact composition reference match for the prescribed product', { substitutionId: id, mismatches: comparison.mismatches })
    }
    if (blockers.length > 0) throw conflict('REPLACEMENT_NOT_PERMITTED', 'The chosen reference product can no longer be used as an Rx substitution', { substitutionId: id, blockers })
    const note = String(input.note ?? '').trim().slice(0, 500) || null
    const updated = db
      .prepare("UPDATE rx_substitutions SET status = 'verified', verified_by = ?, verified_at = ?, verification_note = ?, updated_at = ? WHERE id = ? AND store_id = ? AND status = 'prescriber_approved'")
      .run(ctx.actor.userId, nowStr, note, nowStr, id, storeId)
    if (Number(updated.changes ?? 0) !== 1) throw conflict('RX_SUBSTITUTION_STATE', 'The substitution changed while verifying; refresh and retry', { substitutionId: id })
    writeAudit(db, {
      storeId,
      actorUserId: ctx.actor.userId,
      action: 'rx_substitution.verified',
      entityType: 'rx_substitution',
      entityId: id,
      before: { status: 'prescriber_approved', verifiedBy: null, verifiedAt: null },
      after: { status: 'verified', verifiedBy: ctx.actor.userId, verifiedAt: nowStr, note, prescriberApprovalReference: row.prescriber_approval_reference, prescriberApprovalMethod: row.prescriber_approval_method, originalProductId: row.original_product_id, replacementProductId: row.replacement_product_id, prescriptionId: row.prescription_id },
      now,
    })
    return mapRxSubstitutionView(db, storeId, loadRxRow(db, storeId, id))
  })
}

export interface RejectSubstitutionInput {
  reason: string
}

/** POST /api/composition-reference/substitutions/:id/reject — reject/cancel a pending substitution with a reason. */
export function rejectRxSubstitution(ctx: ServiceContext, id: string, input: RejectSubstitutionInput): RxSubstitutionView {
  assertPermission(ctx, 'rx.verify')
  return withImmediate(ctx.db, () => {
    const db = ctx.db
    const storeId = ctx.actor.storeId
    const now = ctx.now()
    const nowStr = now.toISOString()
    const row = loadRxRow(db, storeId, id)
    const reason = String(input.reason ?? '').trim()
    if (!reason) throw badRequest('VALIDATION_ERROR', 'A rejection/cancellation reason is required')
    if (reason.length > 500) throw badRequest('VALIDATION_ERROR', 'The rejection reason must be at most 500 characters')
    if (row.status === 'rejected') return mapRxSubstitutionView(db, storeId, row)
    if (row.status === 'verified') throw conflict('RX_SUBSTITUTION_ALREADY_VERIFIED', 'A verified substitution is evidence and cannot be rejected; dispense or follow the return/void workflows instead', { substitutionId: id, status: row.status })
    if (row.status === 'cancelled') throw conflict('RX_SUBSTITUTION_STATE', 'This substitution was already cancelled', { substitutionId: id, status: row.status })
    const updated = db
      .prepare("UPDATE rx_substitutions SET status = 'rejected', rejected_by = ?, rejected_at = ?, rejection_reason = ?, updated_at = ? WHERE id = ? AND store_id = ? AND status IN ('requested','prescriber_approved')")
      .run(ctx.actor.userId, nowStr, reason, nowStr, id, storeId)
    if (Number(updated.changes ?? 0) !== 1) throw conflict('RX_SUBSTITUTION_STATE', 'The substitution changed while rejecting; refresh and retry', { substitutionId: id })
    writeAudit(db, {
      storeId,
      actorUserId: ctx.actor.userId,
      action: 'rx_substitution.rejected',
      entityType: 'rx_substitution',
      entityId: id,
      before: { status: row.status },
      after: { status: 'rejected', rejectedBy: ctx.actor.userId, rejectedAt: nowStr, reason },
      now,
    })
    return mapRxSubstitutionView(db, storeId, loadRxRow(db, storeId, id))
  })
}

// ---------------------------------------------------------------------------
// Sale-gate helpers
// ---------------------------------------------------------------------------

/** Verified substitutions for this prescription + replacement product, oldest verification first. */
export function listVerifiedSubstitutionsForSale(db: Db, storeId: string, prescriptionId: string, replacementProductId: string): RxSubstitutionRow[] {
  return db
    .prepare(
      `SELECT * FROM rx_substitutions WHERE store_id = ? AND prescription_id = ? AND replacement_product_id = ? AND status = 'verified'
       AND verified_at IS NOT NULL AND prescriber_approval_method IS NOT NULL AND prescriber_approval_reference IS NOT NULL AND prescriber_approval_at IS NOT NULL
       ORDER BY verified_at, rowid`,
    )
    .all(storeId, prescriptionId, replacementProductId) as unknown as RxSubstitutionRow[]
}

/** True when any verified substitution exists for the prescription + replacement product (used to force Rx consumption even if the replacement schedule changed). */
export function hasVerifiedSubstitutionForReplacement(db: Db, storeId: string, prescriptionId: string, replacementProductId: string): boolean {
  const row = db
    .prepare(
      `SELECT 1 AS ok FROM rx_substitutions WHERE store_id = ? AND prescription_id = ? AND replacement_product_id = ? AND status = 'verified'
       AND verified_at IS NOT NULL AND prescriber_approval_reference IS NOT NULL LIMIT 1`,
    )
    .get(storeId, prescriptionId, replacementProductId) as { ok: number } | undefined
  return Boolean(row?.ok)
}

/** Re-validate a verified substitution at sale time: still exact-match + permitted + approval evidence present. */
export function validateSubstitutionForSale(db: Db, storeId: string, row: RxSubstitutionRow, bd: string): { ok: boolean; blockers: Array<{ code: string; message: string }> } {
  const blockers: Array<{ code: string; message: string }> = []
  if (row.status !== 'verified' || !row.verified_at || !row.verified_by) blockers.push({ code: 'NOT_VERIFIED', message: 'The substitution is not pharmacist-verified.' })
  if (!row.prescriber_approval_method || !row.prescriber_approval_reference || !row.prescriber_approval_at) blockers.push({ code: 'PRESCRIBER_APPROVAL_MISSING', message: 'Documented prescriber approval is missing.' })
  if (row.prescriber_approval_at && row.verified_at) {
    const approvedMs = new Date(row.prescriber_approval_at).getTime()
    const verifiedMs = new Date(row.verified_at).getTime()
    if (!Number.isFinite(approvedMs) || !Number.isFinite(verifiedMs) || approvedMs > verifiedMs) {
      blockers.push({ code: 'APPROVAL_AFTER_VERIFICATION', message: 'Documented prescriber approval time must not be later than pharmacist verification.' })
    }
  } else if (row.prescriber_approval_at) {
    blockers.push({ code: 'APPROVAL_CHRONOLOGY_INVALID', message: 'Approval/verification timestamps could not be ordered.' })
  }
  const { comparison, blockers: refBlockers } = validateReplacementNow(db, storeId, row.original_product_id, row.replacement_product_id, bd)
  if (!comparison.exact) blockers.push({ code: 'COMPOSITION_NO_LONGER_EQUIVALENT', message: 'The original and replacement products are no longer exact composition matches.' })
  for (const blocker of refBlockers) {
    if (blocker.code === 'NOT_EXACT_MATCH' || blocker.code === 'SAME_PRODUCT') continue
    blockers.push({ code: blocker.code, message: blocker.message })
  }
  return { ok: blockers.length === 0, blockers }
}

export interface SaleSubstitutionEvidence {
  id: string
  prescriptionId: string
  prescriptionLineId: string
  originalProductId: string
  originalProductName: string
  originalProductStrength: string | null
  originalSkuCode: string | null
  replacementProductId: string
  replacementProductName: string
  prescriberApproval: { method: string; reference: string; approvedAt: string }
  verifiedAt: string | null
  verifiedByName: string | null
  requestedAt: string
}

function productNameFromSnapshot(snapshot: Record<string, any>): { name: string; strength: string | null; skuCode: string | null } {
  return { name: String(snapshot.name ?? ''), strength: typeof snapshot.strength === 'string' ? snapshot.strength : null, skuCode: typeof snapshot.skuCode === 'string' ? snapshot.skuCode : null }
}

/**
 * Invoice-safe substitution evidence: identifies the original request + chosen
 * product, approval document and verification, deliberately excluding patient
 * and prescriber PII (invoice keeps only the existing prescription reference).
 */
export function saleSubstitutionEvidence(db: Db, storeId: string, ids: string[]): Map<string, SaleSubstitutionEvidence> {
  const unique = [...new Set(ids.filter(Boolean))]
  const out = new Map<string, SaleSubstitutionEvidence>()
  if (unique.length === 0) return out
  const placeholders = unique.map(() => '?').join(',')
  const rows = db.prepare(`SELECT * FROM rx_substitutions WHERE store_id = ? AND id IN (${placeholders})`).all(storeId, ...unique) as unknown as RxSubstitutionRow[]
  for (const row of rows) {
    const original = productNameFromSnapshot(fromJson<Record<string, any>>(row.original_product_snapshot_json, {}))
    const replacement = productNameFromSnapshot(fromJson<Record<string, any>>(row.replacement_product_snapshot_json, {}))
    out.set(row.id, {
      id: row.id,
      prescriptionId: row.prescription_id,
      prescriptionLineId: row.prescription_line_id,
      originalProductId: row.original_product_id,
      originalProductName: original.name,
      originalProductStrength: original.strength,
      originalSkuCode: original.skuCode,
      replacementProductId: row.replacement_product_id,
      replacementProductName: replacement.name,
      prescriberApproval: {
        method: row.prescriber_approval_method ?? '',
        reference: row.prescriber_approval_reference ?? '',
        approvedAt: row.prescriber_approval_at ?? '',
      },
      verifiedAt: row.verified_at,
      verifiedByName: userDisplayName(db, row.verified_by),
      requestedAt: row.requested_at,
    })
  }
  return out
}

/** For the sale gate: has any substitution (any status) been requested for this Rx + replacement? */
export function latestSubstitutionForSale(db: Db, storeId: string, prescriptionId: string, replacementProductId: string): RxSubstitutionRow | undefined {
  return db
    .prepare('SELECT * FROM rx_substitutions WHERE store_id = ? AND prescription_id = ? AND replacement_product_id = ? ORDER BY rowid DESC LIMIT 1')
    .get(storeId, prescriptionId, replacementProductId) as RxSubstitutionRow | undefined
}
