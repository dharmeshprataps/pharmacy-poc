/**
 * Product master / catalog service.
 *
 * Covers MD-01..MD-04, SYS-11, INV-04 (rack metadata) and the catalog side of
 * PUR-01 (supplier master lives in services/suppliers.ts).
 *
 * Conventions:
 *  - every store-scoped read filters by ctx.actor.storeId;
 *  - every mutation calls assertPermission at the service boundary;
 *  - routes wrap mutations in withImmediate via writeRoute and services also
 *    join the same transaction for direct callers;
 *  - stock balances are always derived from the append-only stock_movements
 *    table (never from a stored quantity).
 */
import type { Db } from '../db'
import { fromJson, newId, pagination, stableStringify, toJson, withImmediate } from '../db'
import type { ServiceContext } from '../context'
import { assertPermission, businessDate } from '../context'
import { badRequest, conflict, notFound } from '../../shared/errors'
import { isIsoDate } from '../../shared/dates'
import { roundHalfUp } from '../../shared/money'
import { validateUnitDefs, type UnitDef } from '../../shared/units'
import { writeAudit } from '../audit'
import {
  getProduct,
  getProductUnits,
  getRuleForDate,
  listEligibleLots,
  lotBalances,
  type LotRow,
  type ProductRow,
  type ProductRuleRow,
  type ProductUnitRow,
  type StockState,
} from './inventory-core'
import {
  CATALOGUE_PRODUCT_FIELDS,
  CLASSIFICATION_FIELD_KEYS,
  CRITICAL_CATALOGUE_FIELDS,
  PRODUCT_FIELD_KEYS,
  VERIFICATION_CLOCK_SKEW_MS,
  catalogueAliasesFor,
  catalogueUnitsFor,
  compositionChanged,
  currentAllowSharedBarcode,
  ensureProductHistory,
  recordCatalogueVersion,
  recordProductProvenance,
  type CatalogueChangeOrigin,
} from './catalogue-history'

export const SCHEDULES = ['otc', 'h', 'h1', 'x', 'ndps', 'unverified'] as const
export type Schedule = (typeof SCHEDULES)[number]

export const ALIAS_KINDS = ['name', 'barcode', 'supplier_code'] as const
export type AliasKind = (typeof ALIAS_KINDS)[number]

const SKU_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,39}$/
const HSN_RE = /^\d{4}(\d{2}){0,2}$/
const BARCODE_RE = /^[A-Za-z0-9._-]{4,40}$/
const ALIAS_RE = /^[a-zA-Z0-9][a-zA-Z0-9 .,&()/_-]{0,119}$/
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested in tests/unit/catalog.test.ts)
// ---------------------------------------------------------------------------

export type MatchType = 'barcode' | 'sku' | 'alias' | 'name_exact' | 'prefix' | 'contains' | 'fuzzy' | 'list'

export interface MatchCandidate {
  skuCode: string
  name: string
  brand?: string | null
  genericName?: string | null
  barcode?: string | null
  aliases: Array<{ alias: string; kind: string }>
}

/** Lowercase, strip accents/punctuation and collapse whitespace for lookup. */
export function normalizeSearchText(value: string): string {
  return String(value ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

/**
 * Bounded Levenshtein distance. Returns `maxDistance + 1` as soon as the
 * distance is known to exceed the bound, which keeps typo lookup cheap.
 */
export function levenshteinDistance(a: string, b: string, maxDistance = 3): number {
  const s = a.length <= b.length ? a : b
  const t = a.length <= b.length ? b : a
  if (t.length - s.length > maxDistance) return maxDistance + 1
  if (s.length === 0) return t.length
  let previous = new Array<number>(s.length + 1)
  for (let i = 0; i <= s.length; i++) previous[i] = i
  for (let j = 1; j <= t.length; j++) {
    const current = new Array<number>(s.length + 1)
    current[0] = j
    let rowMin = current[0]
    for (let i = 1; i <= s.length; i++) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1
      const value = Math.min(previous[i] + 1, current[i - 1] + 1, previous[i - 1] + cost)
      current[i] = value
      if (value < rowMin) rowMin = value
    }
    if (rowMin > maxDistance) return maxDistance + 1
    previous = current
  }
  return previous[s.length]
}

/** Edit-distance budget for a whole (normalised) query string. */
export function fuzzyDistanceThreshold(query: string): number {
  const length = normalizeSearchText(query).replace(/ /g, '').length
  if (length <= 2) return 0
  if (length <= 5) return 1
  if (length <= 9) return 2
  return 3
}

function tokenDistanceBudget(token: string): number {
  if (token.length <= 2) return 0
  return Math.max(1, Math.floor(token.length / 4))
}

/**
 * Bounded typo score for a query against one candidate string. Lower is
 * better. Returns null when the candidate is not a plausible typo match.
 * Whole-string distance is tried first (e.g. "parra 500" vs "para 500"),
 * then token-by-token distance (e.g. "parra 500" vs "demo para 500").
 */
export function fuzzyMatchScore(query: string, candidate: string): number | null {
  const q = normalizeSearchText(query)
  const c = normalizeSearchText(candidate)
  if (!q || !c) return null
  const wholeBudget = fuzzyDistanceThreshold(q)
  if (wholeBudget > 0 && Math.abs(q.length - c.length) <= wholeBudget) {
    const d = levenshteinDistance(q, c, wholeBudget)
    if (d <= wholeBudget) return d
  }
  const qTokens = q.split(' ').filter(Boolean)
  if (qTokens.length === 0) return null
  const cTokens = c.split(' ').filter(Boolean)
  if (cTokens.length === 0) return null
  let total = 0
  for (const token of qTokens) {
    const budget = tokenDistanceBudget(token)
    if (budget === 0) {
      if (!cTokens.includes(token)) return null
      continue
    }
    let best = budget + 1
    for (const candidateToken of cTokens) {
      if (Math.abs(candidateToken.length - token.length) > budget) continue
      const d = levenshteinDistance(token, candidateToken, budget)
      if (d < best) best = d
    }
    if (best > budget) return null
    total += best
  }
  return total
}

/**
 * Rank one product against a search query. Exact identifiers win, then name /
 * alias prefixes, then contains, then bounded typo matches. Pure so the
 * ranking rules are unit-tested without SQLite.
 */
export function classifyProductMatch(
  query: string,
  candidate: MatchCandidate,
): { matchType: MatchType; rank: number; fuzzyDistance: number | null } | null {
  const raw = String(query ?? '').trim().toLowerCase()
  const norm = normalizeSearchText(query)
  if (!raw || !norm) return null
  const barcode = String(candidate.barcode ?? '').trim().toLowerCase()
  const aliases = candidate.aliases.map((a) => ({
    kind: a.kind,
    raw: String(a.alias ?? '').trim().toLowerCase(),
    norm: normalizeSearchText(a.alias),
  }))
  if (barcode && raw === barcode) return { matchType: 'barcode', rank: 0, fuzzyDistance: null }
  if (aliases.some((a) => a.kind === 'barcode' && a.raw === raw)) return { matchType: 'barcode', rank: 0, fuzzyDistance: null }
  const nSku = normalizeSearchText(candidate.skuCode)
  const nName = normalizeSearchText(candidate.name)
  if (nSku && nSku === norm) return { matchType: 'sku', rank: 1, fuzzyDistance: null }
  if (aliases.some((a) => a.norm && a.norm === norm)) return { matchType: 'alias', rank: 2, fuzzyDistance: null }
  if (nName && nName === norm) return { matchType: 'name_exact', rank: 3, fuzzyDistance: null }
  if (nName.startsWith(norm) || nSku.startsWith(norm)) return { matchType: 'prefix', rank: 4, fuzzyDistance: null }
  if (aliases.some((a) => a.norm && a.norm.startsWith(norm))) return { matchType: 'prefix', rank: 4, fuzzyDistance: null }
  const nBrand = normalizeSearchText(candidate.brand ?? '')
  const nGeneric = normalizeSearchText(candidate.genericName ?? '')
  const haystack = [nName, nSku, nBrand, nGeneric, ...aliases.map((a) => a.norm)].filter(Boolean).join(' ')
  if (nName.includes(norm) || nSku.includes(norm) || nGeneric.includes(norm) || nBrand.includes(norm)) {
    return { matchType: 'contains', rank: 5, fuzzyDistance: null }
  }
  if (aliases.some((a) => a.norm && a.norm.includes(norm))) return { matchType: 'contains', rank: 5, fuzzyDistance: null }
  const qTokens = norm.split(' ').filter(Boolean)
  if (qTokens.length > 1 && qTokens.every((t) => haystack.includes(t))) {
    return { matchType: 'contains', rank: 5, fuzzyDistance: null }
  }
  if (qTokens.length > 0 && qTokens.every((t) => t.length <= 2 && haystack.includes(t))) {
    return { matchType: 'contains', rank: 5, fuzzyDistance: null }
  }
  let bestFuzzy: number | null = null
  const fuzzyTargets = [candidate.name, candidate.skuCode, candidate.brand ?? '', candidate.genericName ?? '', ...candidate.aliases.map((a) => a.alias)]
  for (const target of fuzzyTargets) {
    const score = fuzzyMatchScore(query, target)
    if (score !== null && (bestFuzzy === null || score < bestFuzzy)) bestFuzzy = score
  }
  if (bestFuzzy !== null) return { matchType: 'fuzzy', rank: 7, fuzzyDistance: bestFuzzy }
  return null
}

function unitCodeFromLabel(label: string, fallback: string): string {
  const slug = String(label ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/^([0-9])/, 'u$1')
  if (slug.length >= 2 && slug.length <= 24 && /^[a-z]/.test(slug)) return slug
  return fallback
}

/**
 * Derive a default base + pack (+ optional box) unit hierarchy for a product.
 * Non-splittable products may only be sold/purchased as a whole pack (factor
 * equals packSizeBase); a pack size of 1 is itself the base unit.
 */
export function deriveUnitDefs(input: {
  baseUnitLabel: string
  packLabel: string
  packSizeBase: number
  splittable: boolean
  boxesPerCase?: number | null
}): UnitDef[] {
  const baseCode = unitCodeFromLabel(input.baseUnitLabel, 'unit')
  const packSize = input.packSizeBase
  if (!Number.isInteger(packSize) || packSize < 1) throw new Error('Pack size must be a positive integer')
  if (packSize === 1) {
    return [
      {
        code: baseCode,
        label: input.baseUnitLabel,
        factorToBase: 1,
        canSell: true,
        canPurchase: true,
        isDefaultSale: true,
        isDefaultPurchase: true,
      },
    ]
  }
  const packCode = baseCode === 'pack' ? 'pack_unit' : 'pack'
  const packLabel = input.packLabel?.trim() || `Pack of ${packSize}`
  if (!input.splittable) {
    // The shared unit validator requires every unit to be usable for sale or
    // purchase. A non-splittable product can never SELL loose base units; the
    // base unit stays purchasable so the pack hierarchy remains explicit while
    // only the whole pack is sellable (seed convention).
    return [
      { code: baseCode, label: input.baseUnitLabel, factorToBase: 1, canSell: false, canPurchase: true },
      { code: packCode, label: packLabel, factorToBase: packSize, canSell: true, canPurchase: true, isDefaultSale: true, isDefaultPurchase: true },
    ]
  }
  const units: UnitDef[] = [
    { code: baseCode, label: input.baseUnitLabel, factorToBase: 1, canSell: true, canPurchase: true, isDefaultSale: true, isDefaultPurchase: false },
    { code: packCode, label: packLabel, factorToBase: packSize, canSell: true, canPurchase: true, isDefaultSale: false, isDefaultPurchase: true },
  ]
  const boxes = input.boxesPerCase ?? 0
  if (Number.isInteger(boxes) && boxes > 1) {
    let boxCode = 'box'
    if (boxCode === baseCode || boxCode === packCode) boxCode = 'case'
    if (boxCode !== baseCode && boxCode !== packCode) {
      units.push({
        code: boxCode,
        label: `Box of ${boxes} packs`,
        factorToBase: packSize * boxes,
        canSell: true,
        canPurchase: true,
        isDefaultSale: false,
        isDefaultPurchase: false,
      })
    }
  }
  return units
}

/**
 * Validate a custom unit hierarchy against pack configuration:
 *  - shared units validator (integer factors, base unit, sale/purchase units);
 *  - every factor must be 1, the pack size, or a whole multiple of the pack;
 *  - a pack unit (factor === packSizeBase) must exist;
 *  - splittable products must allow loose base-unit sale; non-splittable
 *    products may only sell/purchase whole packs.
 */
export function validateProductUnitsForProduct(units: UnitDef[], packSizeBase: number, splittable: boolean): void {
  try {
    validateUnitDefs(units)
  } catch (error) {
    throw badRequest('INVALID_UNITS', (error as Error).message)
  }
  if (!Number.isInteger(packSizeBase) || packSizeBase < 1) throw badRequest('INVALID_PACK', 'Pack size must be a positive integer')
  const base = units.find((u) => u.factorToBase === 1)
  if (!base) throw badRequest('INVALID_UNITS', 'A base unit with factor 1 is required')
  for (const u of units) {
    if (u.factorToBase < 1 || !Number.isSafeInteger(u.factorToBase)) throw badRequest('INVALID_UNITS', `Unit ${u.code} needs a positive integer factor`)
    const allowed = u.factorToBase === 1 || u.factorToBase === packSizeBase || (u.factorToBase > packSizeBase && u.factorToBase % packSizeBase === 0)
    if (!allowed) {
      throw badRequest('INVALID_UNITS', `Unit ${u.code} factor ${u.factorToBase} does not align with the pack size of ${packSizeBase}`)
    }
    if (!splittable && u.factorToBase !== packSizeBase && u.canSell) {
      throw badRequest('NON_SPLITTABLE_UNIT', `Non-splittable products may only sell whole packs (factor ${packSizeBase}); unit ${u.code} has factor ${u.factorToBase}`)
    }
  }
  const packExists = units.some((u) => u.factorToBase === packSizeBase)
  if (!packExists) throw badRequest('INVALID_UNITS', `A pack unit with factor ${packSizeBase} is required`)
  if (splittable && !base.canSell) {
    throw badRequest('INVALID_UNITS', 'Splittable products must allow sale of the base (loose) unit')
  }
}

/** Resolve a sale unit into integer base units for ledger callers (MD-03). */
export function resolveSaleUnit(
  db: Db,
  storeId: string,
  productId: string,
  unitCode: string,
  qtyUnits: number,
): { unit: ProductUnitRow; qtyBase: number; product: ProductRow } {
  if (!Number.isInteger(qtyUnits) || qtyUnits <= 0) throw badRequest('INVALID_QUANTITY', 'Quantity must be a positive whole number of sale units')
  const product = getProduct(db, storeId, productId)
  if (product.status !== 'active') throw conflict('PRODUCT_ARCHIVED', 'This product is archived and cannot be sold; create a new variant')
  const units = getProductUnits(db, productId)
  const unit = units.find((u) => u.code === unitCode)
  if (!unit) throw conflict('UNKNOWN_UNIT', `Unit "${unitCode}" is not configured for this product`)
  if (!product.splittable && unit.factor_to_base !== product.pack_size_base) {
    throw conflict('NON_SPLITTABLE_UNIT', `This product is not splittable; sell a whole pack (${product.pack_label}) instead`)
  }
  if (!unit.can_sell) throw conflict('UNIT_NOT_SELLABLE', `Unit "${unit.label}" cannot be sold for this product`)
  const qtyBase = qtyUnits * unit.factor_to_base
  if (!Number.isSafeInteger(qtyBase) || qtyBase <= 0) throw badRequest('INVALID_QUANTITY', 'Quantity is too large')
  return { unit, qtyBase, product }
}

// ---------------------------------------------------------------------------
// Row / view types
// ---------------------------------------------------------------------------

export interface RuleInput {
  effectiveFrom?: string
  effectiveTo?: string | null
  hsn: string
  gstRateBp: number
  taxInclusive?: boolean
  schedule: Schedule
  prescriptionRequired?: boolean
  classificationVerified?: boolean
  storageClass?: string | null
  source?: string | null
  verifiedAt?: string | null
}

export interface ProductInput {
  skuCode: string
  name: string
  brand?: string | null
  genericName?: string | null
  composition?: unknown[]
  strength?: string | null
  dosageForm?: string | null
  route?: string | null
  releaseType?: string | null
  manufacturer?: string | null
  packSizeBase: number
  packLabel: string
  baseUnitLabel: string
  boxesPerCase?: number | null
  barcode?: string | null
  category?: string | null
  defaultRack?: string | null
  splittable?: boolean
  notes?: string | null
  provenance?: Record<string, unknown>
  units?: UnitDef[]
  rule: RuleInput
  aliases?: Array<string | { alias: string; kind?: AliasKind }>
  allowSharedBarcode?: boolean
}

export interface ProductPatchInput {
  skuCode?: string
  name?: string
  brand?: string | null
  genericName?: string | null
  composition?: unknown[]
  strength?: string | null
  dosageForm?: string | null
  route?: string | null
  releaseType?: string | null
  manufacturer?: string | null
  packSizeBase?: number
  packLabel?: string
  baseUnitLabel?: string
  boxesPerCase?: number | null
  barcode?: string | null
  category?: string | null
  defaultRack?: string | null
  splittable?: boolean
  notes?: string | null
  provenance?: Record<string, unknown>
  units?: UnitDef[]
  aliases?: Array<string | { alias: string; kind?: AliasKind }>
  allowSharedBarcode?: boolean
}

export interface ProductSearchQuery {
  q?: string
  rack?: string
  status?: 'active' | 'archived' | 'all'
  category?: string
  limit?: number
  offset?: number
}

export interface SupplierLite {
  id: string
  code: string
  name: string
}

export interface ProductDetail {
  product: ProductView
  units: ProductUnitView[]
  rules: ProductRuleView[]
  currentRule: ProductRuleView | null
  aliases: ProductAliasView[]
  stockSummary: ProductStockSummary
  stockPolicy: StockPolicyView
  businessDate: string
  unresolvedClassification: boolean
  classificationStatus: 'verified' | 'unverified' | 'missing'
}

export interface ProductView {
  id: string
  skuCode: string
  name: string
  brand: string | null
  genericName: string | null
  composition: unknown[]
  strength: string | null
  dosageForm: string | null
  route: string | null
  releaseType: string | null
  manufacturer: string | null
  packSizeBase: number
  packLabel: string
  baseUnitLabel: string
  boxesPerCase: number | null
  barcode: string | null
  category: string | null
  defaultRack: string | null
  splittable: boolean
  status: 'active' | 'archived'
  notes: string | null
  provenance: Record<string, unknown>
  version: number
  createdAt: string
  updatedAt: string
}

export interface ProductUnitView {
  id: string
  code: string
  label: string
  factorToBase: number
  canSell: boolean
  canPurchase: boolean
  isDefaultSale: boolean
  isDefaultPurchase: boolean
}

export interface ProductRuleView {
  id: string
  productId: string
  effectiveFrom: string
  effectiveTo: string | null
  hsn: string
  gstRateBp: number
  taxInclusive: boolean
  schedule: Schedule
  prescriptionRequired: boolean
  classificationVerified: boolean
  storageClass: string | null
  source: string | null
  verifiedAt: string | null
  createdBy: string | null
  createdAt: string
}

export interface ProductAliasView {
  id: string
  productId: string
  alias: string
  kind: AliasKind
  createdAt: string
}

export interface StockPolicyView {
  productId: string
  minStockBase: number
  targetStockBase: number
  safetyStockBase: number
  defaultSupplierId: string | null
  updatedAt: string | null
}

export interface ProductStockSummary {
  totalSaleableBase: number
  totalReservedBase: number
  totalQuarantinedBase: number
  totalRecalledBase: number
  totalExpiredBase: number
  totalReturnedBase: number
  totalDisposedBase: number
  totalInTransitBase: number
  totalBase: number
  saleableValuePaise: number
  totalValuePaise: number
  lotCount: number
  lotsWithSaleable: number
  nearestSaleableExpiry: string | null
  earliestLotExpiry: string | null
  racks: string[]
  lots: Array<{
    id: string
    batchNo: string
    expiryDate: string
    expiryPrecision: 'day' | 'month'
    mrpPaise: number
    packSizeBase: number
    rack: string | null
    productRack: string | null
    rackDisplay: string
    supplierId: string | null
    purchaseId: string | null
    purchaseLineId: string | null
    receivedBaseQty: number
    isOpening: boolean
    createdAt: string
    balances: Record<StockState, number>
    totalBase: number
    saleableValuePaise: number
  }>
}

export interface ProductSearchItem extends ProductView {
  composition: unknown[]
  aliases: ProductAliasView[]
  matchType: MatchType
  matchRank: number
  fuzzyDistance: number | null
  totalSaleable: number
  totalReserved: number
  totalQuarantined: number
  totalBase: number
  racks: string[]
  rack: string | null
  nearestExpiry: string | null
  mrpPaise: number | null
  mrps: number[]
  lotCount: number
  rule: {
    id: string
    effectiveFrom: string
    schedule: Schedule
    prescriptionRequired: boolean
    classificationVerified: boolean
    hsn: string
    gstRateBp: number
    taxInclusive: boolean
  } | null
  unresolvedClassification: boolean
  classificationStatus: 'verified' | 'unverified' | 'missing'
  sharedBarcode: boolean
}

export interface ProductSearchResult {
  items: ProductSearchItem[]
  total: number
  limit: number
  offset: number
  q: string | null
  status: string
  rack: string | null
  fuzzyFallback: boolean
  didYouMean: string[]
  ambiguousBarcode: boolean
  requiresExplicitSelection: boolean
  catalog: CatalogFreshness
}

export interface CatalogFreshness {
  catalogVersion: string
  generatedAt: string
  lastProductUpdatedAt: string | null
  lastRuleVerifiedAt: string | null
  unresolvedClassificationCount: number
  totalProducts: number
  activeProducts: number
  businessDate: string
}

// ---------------------------------------------------------------------------
// Row mappers / validators
// ---------------------------------------------------------------------------

export function mapProductRow(row: ProductRow): ProductView {
  return {
    id: row.id,
    skuCode: row.sku_code,
    name: row.name,
    brand: row.brand,
    genericName: row.generic_name,
    composition: fromJson<unknown[]>(row.composition_json, []),
    strength: row.strength,
    dosageForm: row.dosage_form,
    route: row.route,
    releaseType: row.release_type,
    manufacturer: row.manufacturer,
    packSizeBase: row.pack_size_base,
    packLabel: row.pack_label,
    baseUnitLabel: row.base_unit_label,
    boxesPerCase: row.boxes_per_case,
    barcode: row.barcode,
    category: row.category,
    defaultRack: row.default_rack,
    splittable: Boolean(row.splittable),
    status: row.status,
    notes: row.notes,
    provenance: fromJson<Record<string, unknown>>(row.provenance_json, {}),
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function mapUnitRow(row: ProductUnitRow): ProductUnitView {
  return {
    id: row.id,
    code: row.code,
    label: row.label,
    factorToBase: row.factor_to_base,
    canSell: Boolean(row.can_sell),
    canPurchase: Boolean(row.can_purchase),
    isDefaultSale: Boolean(row.is_default_sale),
    isDefaultPurchase: Boolean(row.is_default_purchase),
  }
}

export function mapRuleRow(row: ProductRuleRow): ProductRuleView {
  return {
    id: row.id,
    productId: row.product_id,
    effectiveFrom: row.effective_from,
    effectiveTo: row.effective_to,
    hsn: row.hsn,
    gstRateBp: row.gst_rate_bp,
    taxInclusive: Boolean(row.tax_inclusive),
    schedule: row.schedule,
    prescriptionRequired: Boolean(row.prescription_required),
    classificationVerified: Boolean(row.classification_verified),
    storageClass: row.storage_class,
    source: row.source,
    verifiedAt: row.verified_at,
    createdBy: row.created_by,
    createdAt: row.created_at,
  }
}

function mapAliasRow(row: {
  id: string
  product_id: string
  alias: string
  kind: AliasKind
  created_at: string
}): ProductAliasView {
  return { id: row.id, productId: row.product_id, alias: row.alias, kind: row.kind, createdAt: row.created_at }
}

function cleanOptional(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null
  const trimmed = String(value).trim()
  return trimmed === '' ? null : trimmed
}

function assertIsoDate(value: string | undefined | null, field: string, code = 'VALIDATION_ERROR'): string {
  if (!value || !isIsoDate(value)) throw badRequest(code, `${field} must be a real ISO date (YYYY-MM-DD)`)
  return value
}

function validateRuleInput(input: RuleInput, now: Date): {
  effectiveFrom: string
  effectiveTo: string | null
  hsn: string
  gst_rate_bp: number
  tax_inclusive: number
  schedule: Schedule
  prescription_required: number
  classification_verified: number
  storage_class: string | null
  source: string | null
  verified_at: string | null
} {
  const effectiveFrom = assertIsoDate(input.effectiveFrom, 'effectiveFrom')
  let effectiveTo: string | null = null
  if (input.effectiveTo !== undefined && input.effectiveTo !== null && input.effectiveTo !== '') {
    effectiveTo = assertIsoDate(input.effectiveTo, 'effectiveTo')
    if (effectiveTo < effectiveFrom) throw badRequest('INVALID_RULE_WINDOW', 'effectiveTo must be on or after effectiveFrom')
  }
  const hsn = String(input.hsn ?? '').trim()
  if (!HSN_RE.test(hsn)) throw badRequest('INVALID_HSN', 'HSN must be a 4, 6 or 8 digit code')
  if (!Number.isInteger(input.gstRateBp) || input.gstRateBp < 0 || input.gstRateBp > 10000) {
    throw badRequest('INVALID_GST_RATE', 'GST rate must be an integer between 0 and 10000 basis points')
  }
  if (!SCHEDULES.includes(input.schedule)) throw badRequest('INVALID_SCHEDULE', `Schedule must be one of: ${SCHEDULES.join(', ')}`)
  const schedule = input.schedule
  const verified = Boolean(input.classificationVerified)
  const source = cleanOptional(input.source)
  if (verified) {
    if (schedule === 'unverified') throw badRequest('INVALID_CLASSIFICATION', 'A rule with schedule "unverified" cannot be marked classificationVerified')
    if (!source) throw badRequest('CLASSIFICATION_SOURCE_REQUIRED', 'A verified classification must record its source')
  }
  let verifiedAt: string | null = null
  if (verified) {
    if (input.verifiedAt !== undefined && input.verifiedAt !== null && input.verifiedAt !== '') {
      // A verification date may be a plain YYYY-MM-DD or an ISO timestamp (reviewer attestation).
      const rawVerifiedAt = String(input.verifiedAt).trim()
      const parsedVerifiedAt = /^\d{4}-\d{2}-\d{2}$/.test(rawVerifiedAt) ? new Date(`${rawVerifiedAt}T00:00:00.000Z`) : new Date(rawVerifiedAt)
      if (Number.isNaN(parsedVerifiedAt.getTime())) throw badRequest('VALIDATION_ERROR', 'verifiedAt must be a real ISO date or timestamp')
      // MD-05 chronology: a verification time may not be in the future. Times inside the small clock-skew
      // window are clamped to `now` so the audit trail never claims a later verification than the decision.
      if (parsedVerifiedAt.getTime() > now.getTime() + VERIFICATION_CLOCK_SKEW_MS) {
        throw badRequest('VERIFICATION_TIME_IN_FUTURE', 'verifiedAt cannot be in the future', { verifiedAt: rawVerifiedAt, now: now.toISOString() })
      }
      verifiedAt = new Date(Math.min(parsedVerifiedAt.getTime(), now.getTime())).toISOString()
    } else {
      verifiedAt = now.toISOString()
    }
  }
  let prescriptionRequired: boolean
  if (input.prescriptionRequired === undefined) {
    prescriptionRequired = schedule !== 'otc'
  } else {
    prescriptionRequired = Boolean(input.prescriptionRequired)
  }
  if (schedule !== 'otc' && !prescriptionRequired) {
    throw badRequest('INVALID_PRESCRIPTION_FLAG', `Schedule ${schedule} requires prescriptionRequired to be true`)
  }
  if (schedule === 'unverified' && !prescriptionRequired) {
    throw badRequest('INVALID_PRESCRIPTION_FLAG', 'Unverified classifications must require prescription review')
  }
  return {
    effectiveFrom,
    effectiveTo,
    hsn,
    gst_rate_bp: input.gstRateBp,
    tax_inclusive: input.taxInclusive === false ? 0 : 1,
    schedule,
    prescription_required: prescriptionRequired ? 1 : 0,
    classification_verified: verified ? 1 : 0,
    storage_class: cleanOptional(input.storageClass),
    source,
    verified_at: verifiedAt,
  }
}

function validateAlias(alias: string, kind: string): { alias: string; kind: AliasKind } {
  const trimmed = String(alias ?? '').trim().replace(/\s+/g, ' ')
  if (!trimmed || trimmed.length > 120) throw badRequest('INVALID_ALIAS', 'Alias must be 1–120 characters')
  if (!ALIAS_RE.test(trimmed)) throw badRequest('INVALID_ALIAS', 'Alias contains unsupported characters')
  if (!(ALIAS_KINDS as readonly string[]).includes(kind)) throw badRequest('INVALID_ALIAS_KIND', `Alias kind must be one of: ${ALIAS_KINDS.join(', ')}`)
  return { alias: trimmed, kind: kind as AliasKind }
}

function validateProductCore(fields: {
  skuCode: string
  name: string
  packSizeBase: number
  packLabel: string
  baseUnitLabel: string
  boxesPerCase: number | null
  barcode: string | null
  defaultRack: string | null
  strength?: string | null
  dosageForm?: string | null
}): void {
  if (!SKU_RE.test(fields.skuCode)) throw badRequest('INVALID_SKU', 'SKU must be 2–40 characters: letters, digits, dot, underscore or hyphen')
  if (fields.name.trim().length < 2 || fields.name.trim().length > 200) throw badRequest('VALIDATION_ERROR', 'Product name must be 2–200 characters')
  if (!Number.isInteger(fields.packSizeBase) || fields.packSizeBase < 1 || fields.packSizeBase > 100000) {
    throw badRequest('INVALID_PACK', 'Pack size must be a positive whole number of base units (1–100000)')
  }
  if (!fields.packLabel?.trim() || fields.packLabel.trim().length > 80) throw badRequest('VALIDATION_ERROR', 'Pack label is required (max 80 characters)')
  if (!fields.baseUnitLabel?.trim() || fields.baseUnitLabel.trim().length > 40) throw badRequest('VALIDATION_ERROR', 'Base unit label is required (max 40 characters)')
  if (fields.boxesPerCase !== null && (!Number.isInteger(fields.boxesPerCase) || fields.boxesPerCase < 1 || fields.boxesPerCase > 1000)) {
    throw badRequest('INVALID_BOXES_PER_CASE', 'Boxes per case must be a positive whole number (1–1000)')
  }
  if (fields.barcode !== null && !BARCODE_RE.test(fields.barcode)) throw badRequest('INVALID_BARCODE', 'Barcode must be 4–40 letters, digits, dot, underscore or hyphen')
  if (fields.defaultRack !== null && fields.defaultRack.length > 40) throw badRequest('INVALID_RACK', 'Rack must be at most 40 characters')
  if (fields.strength !== undefined && fields.strength !== null && fields.strength.length > 80) throw badRequest('VALIDATION_ERROR', 'Strength must be at most 80 characters')
}

function assertBarcodeAvailable(ctx: ServiceContext, barcode: string | null, excludeProductId?: string): void {
  if (!barcode) return
  const rows = ctx.db
    .prepare('SELECT id, sku_code, name, strength, pack_label FROM products WHERE store_id = ? AND barcode = ? AND id <> ?')
    .all(ctx.actor.storeId, barcode, excludeProductId ?? '') as Array<{ id: string; sku_code: string; name: string; strength: string | null; pack_label: string }>
  if (rows.length > 0) {
    throw conflict(
      'BARCODE_AMBIGUOUS',
      'This barcode is already used by another product variant. Confirm this is a shared manufacturer barcode (allowSharedBarcode: true) or correct the barcode; variants are never merged silently.',
      { barcode, existingVariants: rows.map((r) => ({ id: r.id, skuCode: r.sku_code, name: r.name, strength: r.strength, packLabel: r.pack_label })) },
    )
  }
}

function assertSkuAvailable(ctx: ServiceContext, skuCode: string, excludeProductId?: string): void {
  const existing = ctx.db
    .prepare('SELECT id, name FROM products WHERE store_id = ? AND sku_code = ? AND id <> ?')
    .get(ctx.actor.storeId, skuCode, excludeProductId ?? '') as { id: string; name: string } | undefined
  if (existing) throw conflict('SKU_EXISTS', `SKU ${skuCode} is already assigned to another product`, { skuCode, productId: existing.id, name: existing.name })
}

export function assertProductReferenced(db: Db, productId: string): { referenced: boolean; refs: Record<string, number> } {
  const one = (sql: string) => Number((db.prepare(sql).get(productId) as { c: number }).c)
  const refs = {
    lots: one('SELECT COUNT(*) AS c FROM lots WHERE product_id = ?'),
    movements: one('SELECT COUNT(*) AS c FROM stock_movements WHERE product_id = ?'),
    saleLines: one('SELECT COUNT(*) AS c FROM sale_lines WHERE product_id = ?'),
    saleLineLots: one('SELECT COUNT(*) AS c FROM sale_line_lots WHERE product_id = ?'),
    purchaseLines: one('SELECT COUNT(*) AS c FROM purchase_lines WHERE product_id = ?'),
  }
  return { referenced: Object.values(refs).some((n) => n > 0), refs }
}

function insertRule(
  ctx: ServiceContext,
  productId: string,
  input: RuleInput,
  now: Date,
): ProductRuleRow {
  const fields = validateRuleInput(input, now)
  const id = newId()
  ctx.db
    .prepare(
      `INSERT INTO product_rules(id, store_id, product_id, effective_from, effective_to, hsn, gst_rate_bp, tax_inclusive, schedule, prescription_required, classification_verified, storage_class, source, verified_at, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      ctx.actor.storeId,
      productId,
      fields.effectiveFrom,
      fields.effectiveTo,
      fields.hsn,
      fields.gst_rate_bp,
      fields.tax_inclusive,
      fields.schedule,
      fields.prescription_required,
      fields.classification_verified,
      fields.storage_class,
      fields.source,
      fields.verified_at,
      ctx.actor.userId,
      now.toISOString(),
    )
  return ctx.db.prepare('SELECT * FROM product_rules WHERE id = ?').get(id) as unknown as ProductRuleRow
}

function insertUnitRows(ctx: ServiceContext, productId: string, units: UnitDef[], now: Date): void {
  for (const u of units) {
    ctx.db
      .prepare(
        `INSERT INTO product_units(id, product_id, code, label, factor_to_base, can_sell, can_purchase, is_default_sale, is_default_purchase, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        newId(),
        productId,
        u.code,
        u.label,
        u.factorToBase,
        u.canSell ? 1 : 0,
        u.canPurchase ? 1 : 0,
        u.isDefaultSale ? 1 : 0,
        u.isDefaultPurchase ? 1 : 0,
        now.toISOString(),
      )
  }
}

function rederiveUnitsFor(ctx: ServiceContext, patch: {
  baseUnitLabel: string
  packLabel: string
  packSizeBase: number
  splittable: boolean
  boxesPerCase: number | null
  units?: UnitDef[]
}): UnitDef[] {
  const units =
    patch.units ??
    deriveUnitDefs({
      baseUnitLabel: patch.baseUnitLabel,
      packLabel: patch.packLabel,
      packSizeBase: patch.packSizeBase,
      splittable: patch.splittable,
      boxesPerCase: patch.boxesPerCase,
    })
  validateProductUnitsForProduct(units, patch.packSizeBase, patch.splittable)
  return units
}

function getAliasRows(db: Db, productId: string): Array<{ id: string; product_id: string; alias: string; kind: AliasKind; created_at: string }> {
  return db.prepare('SELECT * FROM product_aliases WHERE product_id = ? ORDER BY created_at, alias').all(productId) as unknown as Array<{
    id: string
    product_id: string
    alias: string
    kind: AliasKind
    created_at: string
  }>
}

function getRuleRows(db: Db, productId: string): ProductRuleRow[] {
  return db.prepare('SELECT * FROM product_rules WHERE product_id = ? ORDER BY effective_from DESC, created_at DESC').all(productId) as unknown as ProductRuleRow[]
}

function classificationFor(rule: ProductRuleRow | null): { status: 'verified' | 'unverified' | 'missing'; unresolved: boolean } {
  if (!rule) return { status: 'missing', unresolved: true }
  if (!rule.classification_verified || rule.schedule === 'unverified') return { status: 'unverified', unresolved: true }
  return { status: 'verified', unresolved: false }
}

export function effectiveRack(lot: Pick<LotRow, 'rack'>, product: Pick<ProductRow, 'default_rack'>): string | null {
  const value = cleanOptional(lot.rack) ?? cleanOptional(product.default_rack)
  return value
}

// ---------------------------------------------------------------------------
// Stock policy
// ---------------------------------------------------------------------------

function mapStockPolicy(productId: string, row: Record<string, unknown> | undefined): StockPolicyView {
  if (!row) {
    return { productId, minStockBase: 0, targetStockBase: 0, safetyStockBase: 0, defaultSupplierId: null, updatedAt: null }
  }
  return {
    productId,
    minStockBase: Number(row.min_stock_base ?? 0),
    targetStockBase: Number(row.target_stock_base ?? 0),
    safetyStockBase: Number(row.safety_stock_base ?? 0),
    defaultSupplierId: (row.default_supplier_id as string | null) ?? null,
    updatedAt: (row.updated_at as string | null) ?? null,
  }
}

export function getStockPolicy(ctx: ServiceContext, productId: string): StockPolicyView {
  assertPermission(ctx, 'catalog.read')
  getProduct(ctx.db, ctx.actor.storeId, productId)
  const row = ctx.db.prepare('SELECT * FROM stock_policies WHERE product_id = ? AND store_id = ?').get(productId, ctx.actor.storeId) as
    | Record<string, unknown>
    | undefined
  return mapStockPolicy(productId, row)
}

export interface StockPolicyInput {
  minStockBase?: number
  targetStockBase?: number
  safetyStockBase?: number
  defaultSupplierId?: string | null
}

function assertNonNegativeInt(value: unknown, field: string, max = 10_000_000): number {
  if (!Number.isInteger(value) || (value as number) < 0 || (value as number) > max) {
    throw badRequest('VALIDATION_ERROR', `${field} must be a non-negative whole number (max ${max})`)
  }
  return value as number
}

export function updateStockPolicy(ctx: ServiceContext, productId: string, input: StockPolicyInput): StockPolicyView {
  assertPermission(ctx, 'catalog.manage')
  return withImmediate(ctx.db, () => {
    const product = getProduct(ctx.db, ctx.actor.storeId, productId)
    const before = getStockPolicy(ctx, productId)
    const next: StockPolicyView = {
      productId,
      minStockBase: input.minStockBase === undefined ? before.minStockBase : assertNonNegativeInt(input.minStockBase, 'minStockBase'),
      targetStockBase: input.targetStockBase === undefined ? before.targetStockBase : assertNonNegativeInt(input.targetStockBase, 'targetStockBase'),
      safetyStockBase: input.safetyStockBase === undefined ? before.safetyStockBase : assertNonNegativeInt(input.safetyStockBase, 'safetyStockBase'),
      defaultSupplierId: input.defaultSupplierId === undefined ? before.defaultSupplierId : cleanOptional(input.defaultSupplierId),
      updatedAt: ctx.now().toISOString(),
    }
    if (next.defaultSupplierId) {
      const supplier = ctx.db.prepare('SELECT id, code, name, active FROM suppliers WHERE id = ? AND store_id = ?').get(next.defaultSupplierId, ctx.actor.storeId) as
        | { id: string; code: string; name: string; active: number }
        | undefined
      if (!supplier) throw badRequest('UNKNOWN_SUPPLIER', 'Default supplier was not found in this store')
      if (!supplier.active) throw conflict('SUPPLIER_ARCHIVED', 'Archived suppliers cannot be chosen as a default supplier; reactivate it first')
    }
    if (next.targetStockBase < next.minStockBase) {
      throw badRequest('INVALID_STOCK_POLICY', 'targetStockBase must be greater than or equal to minStockBase')
    }
    ctx.db
      .prepare(
        `INSERT INTO stock_policies(product_id, store_id, min_stock_base, target_stock_base, safety_stock_base, default_supplier_id, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(product_id) DO UPDATE SET store_id = excluded.store_id, min_stock_base = excluded.min_stock_base,
           target_stock_base = excluded.target_stock_base, safety_stock_base = excluded.safety_stock_base,
           default_supplier_id = excluded.default_supplier_id, updated_at = excluded.updated_at`,
      )
      .run(productId, ctx.actor.storeId, next.minStockBase, next.targetStockBase, next.safetyStockBase, next.defaultSupplierId, next.updatedAt)
    writeAudit(ctx.db, {
      storeId: ctx.actor.storeId,
      actorUserId: ctx.actor.userId,
      action: 'catalog.stock_policy.updated',
      entityType: 'product',
      entityId: productId,
      before,
      after: next,
      now: ctx.now(),
    })
    void product
    return next
  })
}

// ---------------------------------------------------------------------------
// Product detail
// ---------------------------------------------------------------------------

export function getProductDetail(ctx: ServiceContext, productId: string): ProductDetail {
  assertPermission(ctx, 'catalog.read')
  const row = getProduct(ctx.db, ctx.actor.storeId, productId)
  const units = getProductUnits(ctx.db, productId).map(mapUnitRow)
  const ruleRows = getRuleRows(ctx.db, productId)
  const rules = ruleRows.map(mapRuleRow)
  const bd = businessDate(ctx)
  const current = getRuleForDate(ctx.db, ctx.actor.storeId, productId, bd)
  const currentRule = current ? mapRuleRow(current) : null
  const aliases = getAliasRows(ctx.db, productId).map(mapAliasRow)
  const stockSummary = buildStockSummary(ctx.db, ctx.actor.storeId, row)
  const stockPolicy = mapStockPolicy(
    productId,
    ctx.db.prepare('SELECT * FROM stock_policies WHERE product_id = ? AND store_id = ?').get(productId, ctx.actor.storeId) as Record<string, unknown> | undefined,
  )
  const cls = classificationFor(current)
  return {
    product: mapProductRow(row),
    units,
    rules,
    currentRule,
    aliases,
    stockSummary,
    stockPolicy,
    businessDate: bd,
    unresolvedClassification: cls.unresolved,
    classificationStatus: cls.status,
  }
}

function buildStockSummary(db: Db, storeId: string, product: ProductRow): ProductStockSummary {
  const lots = db.prepare('SELECT * FROM lots WHERE store_id = ? AND product_id = ? ORDER BY expiry_date ASC, created_at ASC, id ASC').all(storeId, product.id) as unknown as LotRow[]
  const emptyBalances = (): Record<StockState, number> => ({
    saleable: 0,
    reserved: 0,
    quarantined: 0,
    expired: 0,
    recalled: 0,
    returned: 0,
    disposed: 0,
    in_transit: 0,
  })
  const totals = emptyBalances()
  const rackSet = new Set<string>()
  const summaryLots: ProductStockSummary['lots'] = []
  let saleableValuePaise = 0
  let totalValuePaise = 0
  let lotsWithSaleable = 0
  let nearestSaleableExpiry: string | null = null
  let earliestLotExpiry: string | null = null
  for (const lot of lots) {
    const balances = lotBalances(db, lot.id)
    const totalBase = Object.values(balances).reduce((a, b) => a + b, 0)
    for (const key of Object.keys(totals) as StockState[]) totals[key] += balances[key]
    if (totalBase <= 0) continue
    const saleableValue = roundHalfUp(lot.landed_cost_micros * balances.saleable, 1_000_000)
    const lotValue = roundHalfUp(lot.landed_cost_micros * totalBase, 1_000_000)
    saleableValuePaise += saleableValue
    totalValuePaise += lotValue
    const rack = effectiveRack(lot, product)
    if (rack) rackSet.add(rack)
    if (balances.saleable > 0) {
      lotsWithSaleable += 1
      if (!nearestSaleableExpiry || lot.expiry_date < nearestSaleableExpiry) nearestSaleableExpiry = lot.expiry_date
    }
    if (!earliestLotExpiry || lot.expiry_date < earliestLotExpiry) earliestLotExpiry = lot.expiry_date
    summaryLots.push({
      id: lot.id,
      batchNo: lot.batch_no,
      expiryDate: lot.expiry_date,
      expiryPrecision: lot.expiry_precision,
      mrpPaise: lot.mrp_paise,
      packSizeBase: lot.pack_size_base,
      rack: lot.rack,
      productRack: product.default_rack,
      rackDisplay: rack ?? 'Unassigned',
      supplierId: lot.supplier_id,
      purchaseId: lot.purchase_id,
      purchaseLineId: lot.purchase_line_id,
      receivedBaseQty: lot.received_base_qty,
      isOpening: Boolean(lot.is_opening),
      createdAt: lot.created_at,
      balances,
      totalBase,
      saleableValuePaise: saleableValue,
    })
  }
  const totalBase = Object.values(totals).reduce((a, b) => a + b, 0)
  return {
    totalSaleableBase: totals.saleable,
    totalReservedBase: totals.reserved,
    totalQuarantinedBase: totals.quarantined,
    totalRecalledBase: totals.recalled,
    totalExpiredBase: totals.expired,
    totalReturnedBase: totals.returned,
    totalDisposedBase: totals.disposed,
    totalInTransitBase: totals.in_transit,
    totalBase,
    saleableValuePaise,
    totalValuePaise,
    lotCount: lots.length,
    lotsWithSaleable,
    nearestSaleableExpiry,
    earliestLotExpiry,
    racks: [...rackSet].sort(),
    lots: summaryLots,
  }
}

// ---------------------------------------------------------------------------
// Create / update / archive
// ---------------------------------------------------------------------------


/** MD-05: origin for a manual product write (optionally carrying a legacy provenance.source/version). */
function manualOriginFor(actorUserId: string, provenance: Record<string, unknown> | undefined, origin?: CatalogueChangeOrigin): CatalogueChangeOrigin {
  if (origin) return { actorUserId, ...origin }
  const source = provenance && typeof provenance.source === 'string' && provenance.source.trim() ? provenance.source.trim() : 'Manual entry'
  const version = provenance && typeof provenance.version === 'string' && provenance.version.trim() ? provenance.version.trim() : null
  const ref = provenance && typeof provenance.sourceRef === 'string' && provenance.sourceRef.trim() ? provenance.sourceRef.trim() : null
  return { sourceKind: 'manual', sourceLabel: source, sourceVersion: version, sourceRef: ref, actorUserId }
}

/** MD-05: origin for a classification rule write; a rule's own `source` is the clinical source label. */
function ruleOriginFor(actorUserId: string, ruleSource: string | null, origin?: CatalogueChangeOrigin): CatalogueChangeOrigin {
  if (origin) return { actorUserId, ...origin }
  return { sourceKind: 'manual', sourceLabel: ruleSource ?? 'Manual entry', actorUserId }
}

function productFieldSnapshot(row: ProductRow): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const { field, column } of CATALOGUE_PRODUCT_FIELDS) out[field] = row[column as keyof ProductRow] ?? null
  return out
}

export function createProduct(ctx: ServiceContext, input: ProductInput, origin?: CatalogueChangeOrigin, options: { skipCatalogueHistory?: boolean } = {}): ProductDetail {
  assertPermission(ctx, 'catalog.manage')
  return withImmediate(ctx.db, () => {
    const now = ctx.now()
    const skuCode = String(input.skuCode ?? '').trim().toUpperCase()
    const name = String(input.name ?? '').trim()
    const brand = cleanOptional(input.brand)
    const genericName = cleanOptional(input.genericName)
    const strength = cleanOptional(input.strength)
    const dosageForm = cleanOptional(input.dosageForm)
    const route = cleanOptional(input.route)
    const releaseType = cleanOptional(input.releaseType)
    const manufacturer = cleanOptional(input.manufacturer)
    const packSizeBase = input.packSizeBase
    const packLabel = String(input.packLabel ?? '').trim()
    const baseUnitLabel = String(input.baseUnitLabel ?? '').trim()
    const boxesPerCase = input.boxesPerCase === undefined ? null : input.boxesPerCase
    const barcode = cleanOptional(input.barcode)
    const category = cleanOptional(input.category)
    const defaultRack = cleanOptional(input.defaultRack)
    const splittable = input.splittable !== false
    const notes = cleanOptional(input.notes)
    validateProductCore({ skuCode, name, packSizeBase, packLabel, baseUnitLabel, boxesPerCase, barcode, defaultRack, strength, dosageForm })
    assertSkuAvailable(ctx, skuCode)
    if (!input.allowSharedBarcode) assertBarcodeAvailable(ctx, barcode)
    if (!input.rule) throw badRequest('RULE_REQUIRED', 'An initial effective-dated classification rule is required')
    const ruleFields = validateRuleInput({ ...input.rule, effectiveFrom: input.rule.effectiveFrom ?? businessDate(ctx) }, now)
    if (!ruleFields.effectiveFrom) throw badRequest('VALIDATION_ERROR', 'effectiveFrom is required')
    const units = rederiveUnitsFor(ctx, {
      baseUnitLabel,
      packLabel,
      packSizeBase,
      splittable,
      boxesPerCase,
      units: input.units,
    })
    const id = newId()
    const iso = now.toISOString()
    const provenance: Record<string, unknown> = {
      source: 'manual',
      recordedAt: iso,
      recordedBy: ctx.actor.userId,
      ...(input.provenance ?? {}),
    }
    const composition = Array.isArray(input.composition) ? input.composition : []
    ctx.db
      .prepare(
        `INSERT INTO products(id, store_id, sku_code, name, brand, generic_name, strength, dosage_form, route, release_type, manufacturer, pack_size_base, pack_label, base_unit_label, boxes_per_case, barcode, category, default_rack, splittable, status, composition_json, provenance_json, notes, version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, 1, ?, ?)`,
      )
      .run(
        id,
        ctx.actor.storeId,
        skuCode,
        name,
        brand,
        genericName,
        strength,
        dosageForm,
        route,
        releaseType,
        manufacturer,
        packSizeBase,
        packLabel,
        baseUnitLabel,
        boxesPerCase,
        barcode,
        category,
        defaultRack,
        splittable ? 1 : 0,
        toJson(composition),
        toJson(provenance),
        notes,
        iso,
        iso,
      )
    insertUnitRows(ctx, id, units, now)
    insertRule(ctx, id, { ...input.rule, effectiveFrom: ruleFields.effectiveFrom }, now)
    const aliasInputs = input.aliases ?? []
    const seenAliases = new Set<string>()
    for (const rawAlias of aliasInputs) {
      const candidate = typeof rawAlias === 'string' ? { alias: rawAlias, kind: 'name' as AliasKind } : { alias: rawAlias.alias, kind: rawAlias.kind ?? ('name' as AliasKind) }
      const alias = validateAlias(candidate.alias, candidate.kind)
      const key = `${alias.kind}:${alias.alias.toLowerCase()}`
      if (seenAliases.has(key)) continue
      seenAliases.add(key)
      ctx.db
        .prepare('INSERT INTO product_aliases(id, store_id, product_id, alias, kind, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(newId(), ctx.actor.storeId, id, alias.alias, alias.kind, iso)
    }
    // Import preview performs an exact domain-validation dry run inside a transaction that is rolled
    // back. Audit, per-field provenance and version-snapshot rows cannot change preview outcomes and are
    // discarded by the rollback anyway; skipping them avoids ~12k throwaway inserts per 2,000-row file
    // (measured as the bulk of the preview dry-run's native memory/time). Real approvals (`dryRun=false`)
    // still write all three exactly as before.
    if (!options.skipCatalogueHistory) {
      writeAudit(ctx.db, {
        storeId: ctx.actor.storeId,
        actorUserId: ctx.actor.userId,
        action: 'catalog.product.created',
        entityType: 'product',
        entityId: id,
        after: { skuCode, name, packSizeBase, units, initialRule: ruleFields },
        now,
      })
      // MD-05: per-critical-field provenance + immutable version 1 snapshot (extras incl. composition/units/aliases).
      const resolvedOrigin: CatalogueChangeOrigin = {
        ...manualOriginFor(ctx.actor.userId, provenance, origin),
        extraValues: { ...(origin?.extraValues ?? {}), ...(input.allowSharedBarcode !== undefined ? { allowSharedBarcode: Boolean(input.allowSharedBarcode) } : {}) },
      }
      recordProductProvenance(ctx.db, {
        storeId: ctx.actor.storeId,
        productId: id,
        origin: resolvedOrigin,
        fields: [...CRITICAL_CATALOGUE_FIELDS],
        now,
      })
      recordCatalogueVersion(ctx.db, {
        storeId: ctx.actor.storeId,
        productId: id,
        changeType: resolvedOrigin.changeType ?? 'created',
        origin: resolvedOrigin,
        now,
      })
    }
    return getProductDetail(ctx, id)
  })
}

export function updateProduct(ctx: ServiceContext, productId: string, patch: ProductPatchInput, origin?: CatalogueChangeOrigin): ProductDetail {
  assertPermission(ctx, 'catalog.manage')
  return withImmediate(ctx.db, () => {
    const before = getProduct(ctx.db, ctx.actor.storeId, productId)
    const now = ctx.now()
    const iso = now.toISOString()
    // MD-05: make sure a baseline snapshot/provenance exists before changing the record.
    ensureProductHistory(ctx.db, ctx.actor.storeId, productId, now)
    const beforeUnits = catalogueUnitsFor(ctx.db, productId)
    const beforeAliases = catalogueAliasesFor(ctx.db, productId)
    const beforeAllowSharedBarcode = currentAllowSharedBarcode(ctx.db, ctx.actor.storeId, before as unknown as Record<string, any>)
    const nextSku = patch.skuCode === undefined ? before.sku_code : String(patch.skuCode).trim().toUpperCase()
    const nextPackSize = patch.packSizeBase === undefined ? before.pack_size_base : patch.packSizeBase
    const nextSplittable = patch.splittable === undefined ? Boolean(before.splittable) : patch.splittable
    const nextBaseLabel = patch.baseUnitLabel === undefined ? before.base_unit_label : String(patch.baseUnitLabel).trim()
    const nextPackLabel = patch.packLabel === undefined ? before.pack_label : String(patch.packLabel).trim()
    const nextBoxes = patch.boxesPerCase === undefined ? before.boxes_per_case : patch.boxesPerCase
    const nextBarcode = patch.barcode === undefined ? before.barcode : cleanOptional(patch.barcode)
    const nextDefaultRack = patch.defaultRack === undefined ? before.default_rack : cleanOptional(patch.defaultRack)
    const nextName = patch.name === undefined ? before.name : String(patch.name).trim()
    validateProductCore({
      skuCode: nextSku,
      name: nextName,
      packSizeBase: nextPackSize,
      packLabel: nextPackLabel,
      baseUnitLabel: nextBaseLabel,
      boxesPerCase: nextBoxes,
      barcode: nextBarcode,
      defaultRack: nextDefaultRack,
      strength: patch.strength === undefined ? before.strength : patch.strength,
      dosageForm: patch.dosageForm === undefined ? before.dosage_form : patch.dosageForm,
    })
    const packFieldsChanged =
      nextSku !== before.sku_code ||
      nextPackSize !== before.pack_size_base ||
      nextSplittable !== Boolean(before.splittable) ||
      patch.units !== undefined ||
      nextBaseLabel !== before.base_unit_label ||
      nextPackLabel !== before.pack_label ||
      nextBoxes !== before.boxes_per_case
    const refs = assertProductReferenced(ctx.db, productId)
    if (packFieldsChanged && refs.referenced) {
      throw conflict(
        'PACK_LOCKED',
        'This product is referenced by stock, purchases or sales. SKU, pack size and unit factors are frozen to keep historic quantities and pack snapshots consistent; create a new product variant instead.',
        { productId, referencedBy: refs.refs, guidance: 'Create a new product variant with the new pack/SKU; archive this variant when it is exhausted.' },
      )
    }
    if (nextSku !== before.sku_code) assertSkuAvailable(ctx, nextSku, productId)
    if (nextBarcode !== before.barcode && !patch.allowSharedBarcode) assertBarcodeAvailable(ctx, nextBarcode, productId)
    let nextUnits: UnitDef[] | undefined
    if (packFieldsChanged) {
      nextUnits = rederiveUnitsFor(ctx, {
        baseUnitLabel: nextBaseLabel,
        packLabel: nextPackLabel,
        packSizeBase: nextPackSize,
        splittable: nextSplittable,
        boxesPerCase: nextBoxes,
        units: patch.units,
      })
    }
    const nextComposition = patch.composition === undefined ? fromJson<unknown[]>(before.composition_json, []) : patch.composition
    const nextProvenance = patch.provenance === undefined ? fromJson<Record<string, unknown>>(before.provenance_json, {}) : { ...fromJson<Record<string, unknown>>(before.provenance_json, {}), ...patch.provenance }
    // MD-05: aliases are critical identity/lookup data. A provided aliases list replaces the stored list
    // (validated/deduped exactly like product creation); omitted aliases leave the stored list untouched.
    if (patch.aliases !== undefined) {
      const accepted: Array<{ alias: string; kind: AliasKind }> = []
      const seenAliasKeys = new Set<string>()
      for (const rawAlias of patch.aliases) {
        const candidate = typeof rawAlias === 'string' ? { alias: rawAlias, kind: 'name' as AliasKind } : { alias: rawAlias.alias, kind: rawAlias.kind ?? ('name' as AliasKind) }
        const alias = validateAlias(candidate.alias, candidate.kind)
        const key = `${alias.kind}:${alias.alias.toLowerCase()}`
        if (seenAliasKeys.has(key)) continue
        seenAliasKeys.add(key)
        accepted.push(alias)
      }
      ctx.db.prepare('DELETE FROM product_aliases WHERE product_id = ?').run(productId)
      for (const alias of accepted) {
        ctx.db.prepare('INSERT INTO product_aliases(id, store_id, product_id, alias, kind, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(newId(), ctx.actor.storeId, productId, alias.alias, alias.kind, iso)
      }
    }
    const nextBrand = patch.brand === undefined ? before.brand : cleanOptional(patch.brand)
    const nextGeneric = patch.genericName === undefined ? before.generic_name : cleanOptional(patch.genericName)
    const nextStrength = patch.strength === undefined ? before.strength : cleanOptional(patch.strength)
    const nextForm = patch.dosageForm === undefined ? before.dosage_form : cleanOptional(patch.dosageForm)
    const nextRoute = patch.route === undefined ? before.route : cleanOptional(patch.route)
    const nextRelease = patch.releaseType === undefined ? before.release_type : cleanOptional(patch.releaseType)
    const nextManufacturer = patch.manufacturer === undefined ? before.manufacturer : cleanOptional(patch.manufacturer)
    const nextCategory = patch.category === undefined ? before.category : cleanOptional(patch.category)
    const nextNotes = patch.notes === undefined ? before.notes : cleanOptional(patch.notes)
    ctx.db
      .prepare(
        `UPDATE products SET sku_code = ?, name = ?, brand = ?, generic_name = ?, strength = ?, dosage_form = ?, route = ?, release_type = ?, manufacturer = ?,
           pack_size_base = ?, pack_label = ?, base_unit_label = ?, boxes_per_case = ?, barcode = ?, category = ?, default_rack = ?, splittable = ?,
           composition_json = ?, provenance_json = ?, notes = ?, version = version + 1, updated_at = ? WHERE id = ? AND store_id = ?`,
      )
      .run(
        nextSku,
        nextName,
        nextBrand,
        nextGeneric,
        nextStrength,
        nextForm,
        nextRoute,
        nextRelease,
        nextManufacturer,
        nextPackSize,
        nextPackLabel,
        nextBaseLabel,
        nextBoxes,
        nextBarcode,
        nextCategory,
        nextDefaultRack,
        nextSplittable ? 1 : 0,
        toJson(nextComposition),
        toJson(nextProvenance),
        nextNotes,
        iso,
        productId,
        ctx.actor.storeId,
      )
    if (nextUnits) {
      ctx.db.prepare('DELETE FROM product_units WHERE product_id = ?').run(productId)
      insertUnitRows(ctx, productId, nextUnits, now)
    }
    writeAudit(ctx.db, {
      storeId: ctx.actor.storeId,
      actorUserId: ctx.actor.userId,
      action: 'catalog.product.updated',
      entityType: 'product',
      entityId: productId,
      before: { skuCode: before.sku_code, name: before.name, packSizeBase: before.pack_size_base, splittable: Boolean(before.splittable), defaultRack: before.default_rack, barcode: before.barcode },
      after: { skuCode: nextSku, name: nextName, packSizeBase: nextPackSize, splittable: nextSplittable, defaultRack: nextDefaultRack, barcode: nextBarcode, units: nextUnits },
      now,
    })
    // MD-05: record which critical fields changed against the stored record, with the
    // origin of this edit, then append the new version snapshot + diff. Critical extras
    // (composition/units/aliases/allowSharedBarcode) are compared too, so an extras-only
    // change still updates provenance and is visible in the version diff.
    const afterRow = getProduct(ctx.db, ctx.actor.storeId, productId)
    const beforeFields = productFieldSnapshot(before)
    const afterFields = productFieldSnapshot(afterRow)
    const afterUnits = catalogueUnitsFor(ctx.db, productId)
    const afterAliases = catalogueAliasesFor(ctx.db, productId)
    const afterAllowSharedBarcode = patch.allowSharedBarcode !== undefined ? Boolean(patch.allowSharedBarcode) : beforeAllowSharedBarcode
    const changedProductFields = [
      ...PRODUCT_FIELD_KEYS.filter((field) => JSON.stringify(beforeFields[field] ?? null) !== JSON.stringify(afterFields[field] ?? null)),
      ...(compositionChanged(fromJson(before.composition_json, []), nextComposition) ? ['composition'] : []),
      ...(stableStringify(beforeUnits) !== stableStringify(afterUnits) ? ['units'] : []),
      ...(stableStringify(beforeAliases) !== stableStringify(afterAliases) ? ['aliases'] : []),
      ...(afterAllowSharedBarcode !== beforeAllowSharedBarcode ? ['allowSharedBarcode'] : []),
    ]
    const resolvedOrigin: CatalogueChangeOrigin = {
      ...manualOriginFor(ctx.actor.userId, nextProvenance, origin),
      ...(patch.allowSharedBarcode !== undefined || changedProductFields.includes('allowSharedBarcode')
        ? { extraValues: { ...(origin?.extraValues ?? {}), allowSharedBarcode: afterAllowSharedBarcode } }
        : {}),
    }
    if (changedProductFields.length > 0) {
      recordProductProvenance(ctx.db, { storeId: ctx.actor.storeId, productId, origin: resolvedOrigin, fields: changedProductFields, now })
    }
    recordCatalogueVersion(ctx.db, {
      storeId: ctx.actor.storeId,
      productId,
      changeType: resolvedOrigin.changeType ?? 'updated',
      origin: resolvedOrigin,
      now,
    })
    return getProductDetail(ctx, productId)
  })
}

export function archiveProduct(ctx: ServiceContext, productId: string, reason?: string, origin?: CatalogueChangeOrigin): ProductDetail {
  assertPermission(ctx, 'catalog.manage')
  return withImmediate(ctx.db, () => {
    const before = getProduct(ctx.db, ctx.actor.storeId, productId)
    if (before.status === 'archived') return getProductDetail(ctx, productId)
    const now = ctx.now()
    ensureProductHistory(ctx.db, ctx.actor.storeId, productId, now)
    ctx.db.prepare("UPDATE products SET status = 'archived', version = version + 1, updated_at = ? WHERE id = ? AND store_id = ?").run(now.toISOString(), productId, ctx.actor.storeId)
    writeAudit(ctx.db, {
      storeId: ctx.actor.storeId,
      actorUserId: ctx.actor.userId,
      action: 'catalog.product.archived',
      entityType: 'product',
      entityId: productId,
      reason: cleanOptional(reason),
      before: { status: before.status },
      after: { status: 'archived' },
      now,
    })
    // MD-05: the removal (archive) is a versioned event too; history is never deleted.
    const resolvedOrigin = manualOriginFor(ctx.actor.userId, fromJson<Record<string, unknown>>(before.provenance_json, {}), {
      sourceKind: 'manual',
      sourceLabel: 'Catalogue removal (archive)',
      reason: cleanOptional(reason),
      ...(origin ?? {}),
    })
    recordCatalogueVersion(ctx.db, { storeId: ctx.actor.storeId, productId, changeType: resolvedOrigin.changeType ?? 'archived', origin: resolvedOrigin, now })
    return getProductDetail(ctx, productId)
  })
}

// ---------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------

function windowsOverlap(aFrom: string, aTo: string | null, bFrom: string, bTo: string | null): boolean {
  const aEnd = aTo ?? '9999-12-31'
  const bEnd = bTo ?? '9999-12-31'
  return aFrom <= bEnd && bFrom <= aEnd
}

export function listProductRules(
  ctx: ServiceContext,
  productId: string,
  asOf?: string,
): { items: ProductRuleView[]; current: ProductRuleView | null; businessDate: string; asOf: string; unresolvedClassification: boolean; classificationStatus: 'verified' | 'unverified' | 'missing' } {
  assertPermission(ctx, 'catalog.read')
  getProduct(ctx.db, ctx.actor.storeId, productId)
  const bd = businessDate(ctx)
  const date = asOf ? assertIsoDate(asOf, 'asOf') : bd
  const rows = getRuleRows(ctx.db, productId)
  const current = getRuleForDate(ctx.db, ctx.actor.storeId, productId, date)
  const cls = classificationFor(current)
  return {
    items: rows.map(mapRuleRow),
    current: current ? mapRuleRow(current) : null,
    businessDate: bd,
    asOf: date,
    unresolvedClassification: cls.unresolved,
    classificationStatus: cls.status,
  }
}

function dayBefore(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d))
  dt.setUTCDate(dt.getUTCDate() - 1)
  return dt.toISOString().slice(0, 10)
}

/**
 * Add an effective-dated rule without allowing overlapping windows.
 *
 * A future-dated change is normally added while the current rule is still
 * open-ended (effective_to IS NULL). In that single, unambiguous case the
 * preceding open-ended rule is closed on the day before the new rule starts
 * in the same transaction, so historical dates keep the old rule and future
 * dates use the new one. Any other overlap (same start date, an explicit
 * overlapping end date, or multiple conflicting rules) is rejected with
 * RULE_OVERLAP; callers must close/adjust windows explicitly first.
 */
export function createProductRule(
  ctx: ServiceContext,
  productId: string,
  input: RuleInput,
  origin?: CatalogueChangeOrigin,
): { rule: ProductRuleView; effective: ProductRuleView | null; businessDate: string; closedPreviousRule: ProductRuleView | null } {
  assertPermission(ctx, 'catalog.classification.manage')
  return withImmediate(ctx.db, () => {
    getProduct(ctx.db, ctx.actor.storeId, productId)
    const now = ctx.now()
    ensureProductHistory(ctx.db, ctx.actor.storeId, productId, now)
    const effectiveFrom = input.effectiveFrom ?? businessDate(ctx)
    const fields = validateRuleInput({ ...input, effectiveFrom }, now)
    const existing = getRuleRows(ctx.db, productId)
    const overlaps = existing.filter((r) => windowsOverlap(fields.effectiveFrom, fields.effectiveTo, r.effective_from, r.effective_to))
    let closedPreviousRule: ProductRuleView | null = null
    if (overlaps.length > 0) {
      const only = overlaps[0]
      const canAutoClose =
        overlaps.length === 1 &&
        only.effective_to === null &&
        only.effective_from < fields.effectiveFrom &&
        fields.effectiveFrom > only.effective_from
      if (!canAutoClose) {
        throw conflict('RULE_OVERLAP', 'This effective-dated rule overlaps an existing classification for the same product', {
          productId,
          proposed: { effectiveFrom: fields.effectiveFrom, effectiveTo: fields.effectiveTo },
          conflictingRules: overlaps.map(mapRuleRow),
          guidance: 'Adjust effectiveFrom/effectiveTo so that rule windows do not overlap, or close the previous rule first.',
        })
      }
      const newEnd = dayBefore(fields.effectiveFrom)
      if (newEnd < only.effective_from) {
        throw conflict('RULE_OVERLAP', 'The proposed effectiveFrom is too close to the existing rule start to close the previous window', {
          productId,
          proposed: { effectiveFrom: fields.effectiveFrom },
          conflictingRule: mapRuleRow(only),
        })
      }
      ctx.db.prepare('UPDATE product_rules SET effective_to = ? WHERE id = ? AND product_id = ? AND store_id = ?').run(newEnd, only.id, productId, ctx.actor.storeId)
      closedPreviousRule = mapRuleRow({ ...only, effective_to: newEnd })
    }
    const row = insertRule(ctx, productId, { ...input, effectiveFrom }, now)
    writeAudit(ctx.db, {
      storeId: ctx.actor.storeId,
      actorUserId: ctx.actor.userId,
      action: 'catalog.rule.created',
      entityType: 'product',
      entityId: productId,
      before: closedPreviousRule ? { closedPreviousRule: { id: closedPreviousRule.id, effectiveFrom: closedPreviousRule.effectiveFrom, effectiveTo: null } } : undefined,
      after: { rule: mapRuleRow(row), closedPreviousRule },
      now,
    })
    // MD-05: a classification change bumps the product version and appends provenance + snapshot.
    ctx.db.prepare('UPDATE products SET version = version + 1, updated_at = ? WHERE id = ? AND store_id = ?').run(now.toISOString(), productId, ctx.actor.storeId)
    const resolvedOrigin = ruleOriginFor(ctx.actor.userId, fields.source, origin)
    // Field provenance describes the CURRENTLY effective classification. A future-dated rule is
    // recorded on the rule row + version snapshot, so today's classification provenance stays on the
    // still-effective rule until the new rule becomes current (no false "verified" claim on today's value).
    const effectiveRuleNow = getRuleForDate(ctx.db, ctx.actor.storeId, productId, businessDate(ctx))
    if (effectiveRuleNow && effectiveRuleNow.id === row.id) {
      recordProductProvenance(ctx.db, { storeId: ctx.actor.storeId, productId, origin: resolvedOrigin, fields: CLASSIFICATION_FIELD_KEYS, now })
    }
    recordCatalogueVersion(ctx.db, {
      storeId: ctx.actor.storeId,
      productId,
      changeType: resolvedOrigin.changeType ?? 'classification_added',
      origin: resolvedOrigin,
      now,
    })
    const bd = businessDate(ctx)
    const current = getRuleForDate(ctx.db, ctx.actor.storeId, productId, bd)
    return { rule: mapRuleRow(row), effective: current ? mapRuleRow(current) : null, businessDate: bd, closedPreviousRule }
  })
}

/**
 * MD-05 — approved effective-dated correction/supersede of a classification rule.
 *
 * Unlike `createProductRule` (which only fills an uncovered window / closes a
 * preceding open-ended rule), this path is for a verified source correction:
 *  - new effectiveFrom == an existing rule's start → the old rule row is replaced
 *    (the previous rule remains in the version snapshot + audit before/after);
 *  - new effectiveFrom later than the current rule's start → the previous rule is
 *    closed the day before and the new rule starts on the effective date;
 *  - any other/multiple overlap is refused with RULE_OVERLAP;
 *  - the rule is appended, the product version is bumped and provenance + an
 *    append-only version snapshot ('classification_corrected') are recorded in
 *    the same transaction. Historical sale line snapshots are untouched.
 */
export function correctProductRule(
  ctx: ServiceContext,
  productId: string,
  input: RuleInput,
  origin?: CatalogueChangeOrigin,
): {
  rule: ProductRuleView
  effective: ProductRuleView | null
  businessDate: string
  closedPreviousRule: ProductRuleView | null
  replacedRule: ProductRuleView | null
  changeType: 'classification_added' | 'classification_corrected'
  version: number
} {
  assertPermission(ctx, 'catalog.classification.manage')
  return withImmediate(ctx.db, () => {
    getProduct(ctx.db, ctx.actor.storeId, productId)
    const now = ctx.now()
    const bd = businessDate(ctx)
    const fields = validateRuleInput({ ...input, effectiveFrom: input.effectiveFrom ?? bd }, now)
    const backdated = fields.effectiveFrom < bd
    // MD-05: a correction whose effective date is earlier than today changes the effective-dated
    // classification as of that date (future lookups/quotes/sales and as-of reports that re-derive
    // classification). Require an explicit reviewer/source reason; historical sale-line snapshots,
    // posted documents and audit rows are never mutated and there is no closed-period guard.
    if (backdated && !(origin?.reason && origin.reason.trim())) {
      throw badRequest('CORRECTION_REASON_REQUIRED', 'A backdated classification correction requires a non-empty reviewer note or source reason', {
        productId,
        effectiveFrom: fields.effectiveFrom,
        businessDate: bd,
      })
    }
    ensureProductHistory(ctx.db, ctx.actor.storeId, productId, now)
    const existing = getRuleRows(ctx.db, productId)
    const overlaps = existing.filter((r) => windowsOverlap(fields.effectiveFrom, fields.effectiveTo, r.effective_from, r.effective_to))
    let closedPreviousRule: ProductRuleView | null = null
    let replacedRule: ProductRuleView | null = null
    // Every call through this path is an approved correction/supersede (future-dated additions use createProductRule).
    let changeType: 'classification_added' | 'classification_corrected' = 'classification_corrected'
    if (overlaps.length > 0) {
      if (overlaps.length > 1) {
        throw conflict('RULE_OVERLAP', 'This correction overlaps more than one existing classification rule; resolve the windows explicitly first', {
          productId,
          proposed: { effectiveFrom: fields.effectiveFrom, effectiveTo: fields.effectiveTo },
          conflictingRules: overlaps.map(mapRuleRow),
        })
      }
      const only = overlaps[0]
      if (only.effective_from === fields.effectiveFrom) {
        // Same-start correction: replace the rule row. The old rule stays in the
        // version snapshot + audit before/after; sale line snapshots are untouched.
        ctx.db.prepare('DELETE FROM product_rules WHERE id = ? AND product_id = ? AND store_id = ?').run(only.id, productId, ctx.actor.storeId)
        replacedRule = mapRuleRow(only)
        changeType = 'classification_corrected'
      } else if (only.effective_from < fields.effectiveFrom) {
        const newEnd = dayBefore(fields.effectiveFrom)
        if (newEnd < only.effective_from) {
          throw conflict('RULE_OVERLAP', 'The proposed effectiveFrom is too close to the existing rule start to close the previous window', { productId, proposed: { effectiveFrom: fields.effectiveFrom }, conflictingRule: mapRuleRow(only) })
        }
        // Do not truncate a later rule that the new window would not cover.
        if (fields.effectiveTo !== null && (only.effective_to === null || fields.effectiveTo < only.effective_to)) {
          throw conflict('RULE_OVERLAP', 'The correction would truncate an existing later rule; adjust the effective window explicitly first', {
            productId,
            proposed: { effectiveFrom: fields.effectiveFrom, effectiveTo: fields.effectiveTo },
            conflictingRule: mapRuleRow(only),
          })
        }
        ctx.db.prepare('UPDATE product_rules SET effective_to = ? WHERE id = ? AND product_id = ? AND store_id = ?').run(newEnd, only.id, productId, ctx.actor.storeId)
        closedPreviousRule = mapRuleRow({ ...only, effective_to: newEnd })
      } else {
        throw conflict('RULE_OVERLAP', 'The correction starts before an existing later rule and would overlap it; adjust the effective window explicitly first', {
          productId,
          proposed: { effectiveFrom: fields.effectiveFrom, effectiveTo: fields.effectiveTo },
          conflictingRule: mapRuleRow(only),
        })
      }
    }
    const row = insertRule(ctx, productId, { ...input, effectiveFrom: fields.effectiveFrom }, now)
    ctx.db.prepare('UPDATE products SET version = version + 1, updated_at = ? WHERE id = ? AND store_id = ?').run(now.toISOString(), productId, ctx.actor.storeId)
    const resolvedOrigin = ruleOriginFor(ctx.actor.userId, fields.source, origin)
    recordProductProvenance(ctx.db, { storeId: ctx.actor.storeId, productId, origin: resolvedOrigin, fields: CLASSIFICATION_FIELD_KEYS, now })
    const recorded = recordCatalogueVersion(ctx.db, {
      storeId: ctx.actor.storeId,
      productId,
      changeType: resolvedOrigin.changeType ?? changeType,
      origin: resolvedOrigin,
      now,
    })
    writeAudit(ctx.db, {
      storeId: ctx.actor.storeId,
      actorUserId: ctx.actor.userId,
      action: changeType === 'classification_corrected' ? 'catalog.rule.corrected' : 'catalog.rule.created',
      entityType: 'product',
      entityId: productId,
      before: { ...(replacedRule ? { replacedRule } : {}), ...(closedPreviousRule ? { closedPreviousRule } : {}) },
      after: { rule: mapRuleRow(row), effectiveFrom: fields.effectiveFrom, version: recorded.version, backdated },
      reason: origin?.reason ?? (changeType === 'classification_corrected' ? 'Approved catalogue classification correction' : undefined),
      metadata: { source: fields.source, sourceKind: resolvedOrigin.sourceKind, batchId: resolvedOrigin.batchId, version: recorded.version, changeType, backdated },
      now,
    })
    const current = getRuleForDate(ctx.db, ctx.actor.storeId, productId, bd)
    return { rule: mapRuleRow(row), effective: current ? mapRuleRow(current) : null, businessDate: bd, closedPreviousRule, replacedRule, changeType, version: recorded.version }
  })
}

/**
 * MD-05 import/review helper: future-dated changes use the normal effective-dated
 * rule path; a change effective today or earlier is an approved correction (same-
 * start replacement / close-and-append) so a verified update can take effect
 * without losing the audit trail or historical sale snapshots.
 */
export function applyCatalogueRuleUpdate(
  ctx: ServiceContext,
  productId: string,
  input: RuleInput,
  origin?: CatalogueChangeOrigin,
): { rule: ProductRuleView; effective: ProductRuleView | null; businessDate: string; closedPreviousRule: ProductRuleView | null; replacedRule: ProductRuleView | null; changeType: 'classification_added' | 'classification_corrected'; version: number } {
  const bd = businessDate(ctx)
  const effectiveFrom = input.effectiveFrom ?? bd
  if (effectiveFrom > bd) {
    const result = createProductRule(ctx, productId, input, origin)
    const product = getProduct(ctx.db, ctx.actor.storeId, productId)
    return { ...result, replacedRule: null, changeType: origin?.changeType === 'classification_corrected' ? 'classification_corrected' : 'classification_added', version: Number(product.version) }
  }
  return correctProductRule(ctx, productId, input, origin)
}

// ---------------------------------------------------------------------------
// Aliases
// ---------------------------------------------------------------------------

export function listProductAliases(ctx: ServiceContext, productId: string): { items: ProductAliasView[] } {
  assertPermission(ctx, 'catalog.read')
  getProduct(ctx.db, ctx.actor.storeId, productId)
  return { items: getAliasRows(ctx.db, productId).map(mapAliasRow) }
}

export function addProductAlias(ctx: ServiceContext, productId: string, input: { alias: string; kind?: AliasKind }): { alias: ProductAliasView } {
  assertPermission(ctx, 'catalog.manage')
  return withImmediate(ctx.db, () => {
    getProduct(ctx.db, ctx.actor.storeId, productId)
    const now = ctx.now()
    const alias = validateAlias(input.alias, input.kind ?? 'name')
    const existing = ctx.db
      .prepare('SELECT id FROM product_aliases WHERE store_id = ? AND product_id = ? AND lower(alias) = lower(?) AND kind = ?')
      .get(ctx.actor.storeId, productId, alias.alias, alias.kind) as { id: string } | undefined
    if (existing) throw conflict('ALIAS_EXISTS', 'This alias is already recorded for the product', { aliasId: existing.id })
    const id = newId()
    ctx.db
      .prepare('INSERT INTO product_aliases(id, store_id, product_id, alias, kind, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, ctx.actor.storeId, productId, alias.alias, alias.kind, now.toISOString())
    writeAudit(ctx.db, {
      storeId: ctx.actor.storeId,
      actorUserId: ctx.actor.userId,
      action: 'catalog.alias.added',
      entityType: 'product',
      entityId: productId,
      after: { aliasId: id, alias: alias.alias, kind: alias.kind },
      now,
    })
    return { alias: { id, productId, alias: alias.alias, kind: alias.kind, createdAt: now.toISOString() } }
  })
}

export function deleteProductAlias(ctx: ServiceContext, productId: string, aliasId: string): { ok: true; aliasId: string } {
  assertPermission(ctx, 'catalog.manage')
  return withImmediate(ctx.db, () => {
    getProduct(ctx.db, ctx.actor.storeId, productId)
    const existing = ctx.db.prepare('SELECT * FROM product_aliases WHERE id = ? AND product_id = ? AND store_id = ?').get(aliasId, productId, ctx.actor.storeId) as
      | { id: string; product_id: string; alias: string; kind: AliasKind; created_at: string }
      | undefined
    if (!existing) throw notFound('Product alias')
    ctx.db.prepare('DELETE FROM product_aliases WHERE id = ? AND product_id = ? AND store_id = ?').run(aliasId, productId, ctx.actor.storeId)
    writeAudit(ctx.db, {
      storeId: ctx.actor.storeId,
      actorUserId: ctx.actor.userId,
      action: 'catalog.alias.deleted',
      entityType: 'product',
      entityId: productId,
      before: { aliasId: existing.id, alias: existing.alias, kind: existing.kind },
      now: ctx.now(),
    })
    return { ok: true, aliasId }
  })
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

interface SearchRow extends ProductRow {
  aliasesRaw?: string
}

function searchRows(ctx: ServiceContext, query: ProductSearchQuery, limit: number, offset: number): { rows: ProductRow[]; total: number; matchInfo: Map<string, { matchType: MatchType; rank: number; fuzzyDistance: number | null }> } {
  const qRaw = String(query.q ?? '').trim()
  const qNorm = normalizeSearchText(qRaw)
  const tokens = qNorm.split(' ').filter(Boolean)
  const status = query.status ?? 'active'
  if (!['active', 'archived', 'all'].includes(status)) throw badRequest('INVALID_STATUS', 'status must be active, archived or all')
  const where: string[] = ['p.store_id = ?']
  const params: unknown[] = [ctx.actor.storeId]
  if (status !== 'all') {
    where.push('p.status = ?')
    params.push(status)
  }
  if (query.rack && query.rack.trim()) {
    const rack = query.rack.trim()
    where.push(
      `(EXISTS (SELECT 1 FROM lots lr WHERE lr.product_id = p.id AND lr.store_id = p.store_id AND upper(COALESCE(NULLIF(TRIM(lr.rack), ''), NULLIF(TRIM(p.default_rack), ''), 'Unassigned')) = upper(?))
        OR (NOT EXISTS (SELECT 1 FROM lots lr2 WHERE lr2.product_id = p.id AND lr2.store_id = p.store_id) AND upper(COALESCE(NULLIF(TRIM(p.default_rack), ''), 'Unassigned')) = upper(?)))`,
    )
    params.push(rack, rack)
  }
  if (query.category && query.category.trim()) {
    where.push('lower(COALESCE(p.category, \'\')) = lower(?)')
    params.push(query.category.trim())
  }
  // SYS-10 measured bottleneck: a correlated EXISTS over product_aliases was evaluated once per
  // candidate product and scanned the alias index per product (25k × 6k → ~19 s on the full
  // fixture). An uncorrelated `p.id IN (subquery)` lets SQLite materialise the matching alias
  // product ids once (index on product_aliases(store_id, alias)) and probe by product id
  // (~20 ms, same semantics). No schema change required.
  const aliasClause = `p.id IN (SELECT a.product_id FROM product_aliases a WHERE a.store_id = ? AND lower(a.alias) LIKE ? ESCAPE '\\')`
  if (tokens.length > 0) {
    for (const token of tokens) {
      const pattern = `%${token.replace(/[\\%_]/g, (m) => `\\${m}`)}%`
      where.push(
        `(lower(p.name) LIKE ? ESCAPE '\\' OR lower(p.sku_code) LIKE ? ESCAPE '\\' OR lower(COALESCE(p.brand, '')) LIKE ? ESCAPE '\\'
          OR lower(COALESCE(p.generic_name, '')) LIKE ? ESCAPE '\\' OR lower(COALESCE(p.barcode, '')) LIKE ? ESCAPE '\\'
          OR lower(p.composition_json) LIKE ? ESCAPE '\\' OR ${aliasClause})`,
      )
      params.push(pattern, pattern, pattern, pattern, pattern, pattern, ctx.actor.storeId, pattern)
    }
  }
  const whereSql = where.join(' AND ')
  const total = Number((ctx.db.prepare(`SELECT COUNT(*) AS c FROM products p WHERE ${whereSql}`).get(...(params as never[])) as { c: number }).c)
  const rows = ctx.db
    .prepare(`SELECT p.* FROM products p WHERE ${whereSql} ORDER BY p.name COLLATE NOCASE ASC, p.strength ASC, p.id ASC LIMIT ? OFFSET ?`)
    .all(...(params as never[]), limit, offset) as unknown as ProductRow[]
  const matchInfo = new Map<string, { matchType: MatchType; rank: number; fuzzyDistance: number | null }>()
  if (tokens.length > 0) {
    for (const row of rows) {
      const aliases = getAliasRows(ctx.db, row.id).map((a) => ({ alias: a.alias, kind: a.kind }))
      const cls = classifyProductMatch(qRaw, {
        skuCode: row.sku_code,
        name: row.name,
        brand: row.brand,
        genericName: row.generic_name,
        barcode: row.barcode,
        aliases,
      })
      matchInfo.set(row.id, cls ?? { matchType: 'contains', rank: 5, fuzzyDistance: null })
    }
  }
  return { rows, total, matchInfo }
}

function fuzzySearchRows(ctx: ServiceContext, query: ProductSearchQuery, limit: number, offset: number): { rows: ProductRow[]; total: number; matchInfo: Map<string, { matchType: MatchType; rank: number; fuzzyDistance: number | null }> } {
  const qRaw = String(query.q ?? '').trim()
  const status = query.status ?? 'active'
  const where: string[] = ['p.store_id = ?']
  const params: unknown[] = [ctx.actor.storeId]
  if (status !== 'all') {
    where.push('p.status = ?')
    params.push(status)
  }
  if (query.rack && query.rack.trim()) {
    const rack = query.rack.trim()
    where.push(
      `(EXISTS (SELECT 1 FROM lots lr WHERE lr.product_id = p.id AND lr.store_id = p.store_id AND upper(COALESCE(NULLIF(TRIM(lr.rack), ''), NULLIF(TRIM(p.default_rack), ''), 'Unassigned')) = upper(?))
        OR (NOT EXISTS (SELECT 1 FROM lots lr2 WHERE lr2.product_id = p.id AND lr2.store_id = p.store_id) AND upper(COALESCE(NULLIF(TRIM(p.default_rack), ''), 'Unassigned')) = upper(?)))`,
    )
    params.push(rack, rack)
  }
  if (query.category && query.category.trim()) {
    where.push('lower(COALESCE(p.category, \'\')) = lower(?)')
    params.push(query.category.trim())
  }
  const candidates = ctx.db
    .prepare(`SELECT p.* FROM products p WHERE ${where.join(' AND ')} ORDER BY p.name COLLATE NOCASE ASC, p.id ASC LIMIT 2000`)
    .all(...(params as never[])) as unknown as ProductRow[]
  const scored: Array<{ row: ProductRow; info: { matchType: MatchType; rank: number; fuzzyDistance: number | null } }> = []
  for (const row of candidates) {
    const aliases = getAliasRows(ctx.db, row.id).map((a) => ({ alias: a.alias, kind: a.kind }))
    const cls = classifyProductMatch(qRaw, {
      skuCode: row.sku_code,
      name: row.name,
      brand: row.brand,
      genericName: row.generic_name,
      barcode: row.barcode,
      aliases,
    })
    if (cls && cls.matchType === 'fuzzy') scored.push({ row, info: cls })
  }
  scored.sort((a, b) => (a.info.fuzzyDistance ?? 99) - (b.info.fuzzyDistance ?? 99) || a.row.name.localeCompare(b.row.name) || a.row.id.localeCompare(b.row.id))
  const matchInfo = new Map<string, { matchType: MatchType; rank: number; fuzzyDistance: number | null }>()
  for (const s of scored) matchInfo.set(s.row.id, s.info)
  return { rows: scored.slice(offset, offset + limit).map((s) => s.row), total: scored.length, matchInfo }
}

function decorateSearchRows(
  ctx: ServiceContext,
  rows: ProductRow[],
  matchInfo: Map<string, { matchType: MatchType; rank: number; fuzzyDistance: number | null }>,
  qRaw: string,
  bd: string,
): ProductSearchItem[] {
  if (rows.length === 0) return []
  const ids = rows.map((r) => r.id)
  const placeholders = ids.map(() => '?').join(',')
  const lots = ctx.db
    .prepare(
      `SELECT l.*, COALESCE(SUM(CASE WHEN m.state = 'saleable' THEN m.qty_delta ELSE 0 END), 0) AS saleable,
              COALESCE(SUM(CASE WHEN m.state = 'reserved' THEN m.qty_delta ELSE 0 END), 0) AS reserved,
              COALESCE(SUM(CASE WHEN m.state = 'quarantined' THEN m.qty_delta ELSE 0 END), 0) AS quarantined,
              COALESCE(SUM(m.qty_delta), 0) AS total_qty
       FROM lots l LEFT JOIN stock_movements m ON m.lot_id = l.id
       WHERE l.store_id = ? AND l.product_id IN (${placeholders})
       GROUP BY l.id ORDER BY l.expiry_date ASC, l.created_at ASC, l.id ASC`,
    )
    .all(ctx.actor.storeId, ...ids) as unknown as Array<LotRow & { saleable: number; reserved: number; quarantined: number; total_qty: number }>
  const lotsByProduct = new Map<string, typeof lots>()
  for (const lot of lots) {
    const list = lotsByProduct.get(lot.product_id) ?? []
    list.push(lot)
    lotsByProduct.set(lot.product_id, list)
  }
  const aliasRows = ctx.db
    .prepare(`SELECT * FROM product_aliases WHERE store_id = ? AND product_id IN (${placeholders}) ORDER BY created_at, alias`)
    .all(ctx.actor.storeId, ...ids) as unknown as Array<{ id: string; product_id: string; alias: string; kind: AliasKind; created_at: string }>
  const aliasesByProduct = new Map<string, ProductAliasView[]>()
  for (const a of aliasRows) {
    const list = aliasesByProduct.get(a.product_id) ?? []
    list.push(mapAliasRow(a))
    aliasesByProduct.set(a.product_id, list)
  }
  const barcodes = [...new Set(rows.map((r) => r.barcode).filter((b): b is string => Boolean(b)))]
  const barcodeCounts = new Map<string, number>()
  if (barcodes.length > 0) {
    const bp = barcodes.map(() => '?').join(',')
    const counts = ctx.db
      .prepare(`SELECT barcode, COUNT(*) AS c FROM products WHERE store_id = ? AND barcode IN (${bp}) GROUP BY barcode`)
      .all(ctx.actor.storeId, ...barcodes) as Array<{ barcode: string; c: number }>
    for (const c of counts) barcodeCounts.set(c.barcode, Number(c.c))
    const aliasCounts = ctx.db
      .prepare(`SELECT alias, COUNT(DISTINCT product_id) AS c FROM product_aliases WHERE store_id = ? AND kind = 'barcode' AND alias IN (${bp}) GROUP BY alias`)
      .all(ctx.actor.storeId, ...barcodes) as Array<{ alias: string; c: number }>
    for (const c of aliasCounts) barcodeCounts.set(c.alias, (barcodeCounts.get(c.alias) ?? 0) + Number(c.c))
  }
  return rows.map((row) => {
    const productLots = lotsByProduct.get(row.id) ?? []
    const racks = new Set<string>()
    let nearestExpiry: string | null = null
    let mrpPaise: number | null = null
    const mrps = new Set<number>()
    let totalSaleable = 0
    let totalReserved = 0
    let totalQuarantined = 0
    let totalBase = 0
    for (const lot of productLots) {
      const saleable = Number(lot.saleable ?? 0)
      const reserved = Number(lot.reserved ?? 0)
      const quarantined = Number(lot.quarantined ?? 0)
      const total = Number(lot.total_qty ?? 0)
      totalSaleable += saleable
      totalReserved += reserved
      totalQuarantined += quarantined
      totalBase += total
      if (total > 0) {
        const rack = effectiveRack(lot, row)
        if (rack) racks.add(rack)
      }
      if (saleable > 0) {
        mrps.add(lot.mrp_paise)
        if (nearestExpiry === null || lot.expiry_date < nearestExpiry) {
          nearestExpiry = lot.expiry_date
          mrpPaise = lot.mrp_paise
        }
      }
    }
    const rule = getRuleForDate(ctx.db, ctx.actor.storeId, row.id, bd)
    const cls = classificationFor(rule)
    const info = matchInfo.get(row.id) ?? { matchType: 'list' as MatchType, rank: 8, fuzzyDistance: null }
    const barcode = row.barcode
    const sharedBarcode = Boolean(barcode && (barcodeCounts.get(barcode) ?? 0) > 1)
    return {
      ...mapProductRow(row),
      aliases: aliasesByProduct.get(row.id) ?? [],
      matchType: info.matchType,
      matchRank: info.rank,
      fuzzyDistance: info.fuzzyDistance,
      totalSaleable,
      totalReserved,
      totalQuarantined,
      totalBase,
      racks: [...racks].sort(),
      rack: [...racks].sort()[0] ?? row.default_rack ?? null,
      nearestExpiry,
      mrpPaise,
      mrps: [...mrps].sort((a, b) => a - b),
      lotCount: productLots.length,
      rule: rule
        ? {
            id: rule.id,
            effectiveFrom: rule.effective_from,
            schedule: rule.schedule,
            prescriptionRequired: Boolean(rule.prescription_required),
            classificationVerified: Boolean(rule.classification_verified),
            hsn: rule.hsn,
            gstRateBp: rule.gst_rate_bp,
            taxInclusive: Boolean(rule.tax_inclusive),
          }
        : null,
      unresolvedClassification: cls.unresolved,
      classificationStatus: cls.status,
      sharedBarcode,
    }
  })
}

export function getCatalogStatus(ctx: ServiceContext): CatalogStatus {
  assertPermission(ctx, 'catalog.read')
  const storeId = ctx.actor.storeId
  const bd = businessDate(ctx)
  const products = ctx.db.prepare('SELECT id, name, sku_code, status, updated_at, version FROM products WHERE store_id = ?').all(storeId) as Array<{
    id: string
    name: string
    sku_code: string
    status: string
    updated_at: string
    version: number
  }>
  const ruleRows = ctx.db.prepare('SELECT * FROM product_rules WHERE store_id = ?').all(storeId) as unknown as ProductRuleRow[]
  const currentByProduct = new Map<string, ProductRuleRow>()
  for (const r of ruleRows) {
    if (r.effective_from <= bd && (r.effective_to === null || r.effective_to >= bd)) {
      const previous = currentByProduct.get(r.product_id)
      if (!previous || r.effective_from > previous.effective_from) currentByProduct.set(r.product_id, r)
    }
  }
  const activeProducts = products.filter((p) => p.status === 'active')
  const unresolved: Array<{ id: string; skuCode: string; name: string; schedule: string | null; reason: string }> = []
  for (const p of activeProducts) {
    const rule = currentByProduct.get(p.id) ?? null
    if (!rule) {
      unresolved.push({ id: p.id, skuCode: p.sku_code, name: p.name, schedule: null, reason: 'No effective classification rule covers the business date' })
    } else if (!rule.classification_verified || rule.schedule === 'unverified') {
      unresolved.push({ id: p.id, skuCode: p.sku_code, name: p.name, schedule: rule.schedule, reason: rule.schedule === 'unverified' ? 'Schedule is unverified' : 'Classification has not been verified' })
    }
  }
  const lastProductUpdatedAt = products.reduce<string | null>((max, p) => (!max || p.updated_at > max ? p.updated_at : max), null)
  const lastRuleVerifiedAt = ruleRows.reduce<string | null>((max, r) => (r.verified_at && (!max || r.verified_at > max) ? r.verified_at : max), null)
  const lastRuleCreatedAt = ruleRows.reduce<string | null>((max, r) => (!max || r.created_at > max ? r.created_at : max), null)
  const sources = [...new Set(ruleRows.map((r) => r.source).filter((s): s is string => Boolean(s)))].sort()
  return {
    generatedAt: ctx.now().toISOString(),
    storeId,
    businessDate: bd,
    offline: true,
    productCount: products.length,
    activeProductCount: activeProducts.length,
    archivedProductCount: products.length - activeProducts.length,
    lastProductUpdatedAt,
    lastRuleVerifiedAt,
    lastRuleCreatedAt,
    catalogVersion: `${products.length}:${products.reduce((sum, p) => sum + Number(p.version ?? 0), 0)}:${lastProductUpdatedAt ?? 'none'}:${lastRuleCreatedAt ?? 'none'}`,
    unresolvedClassificationCount: unresolved.length,
    unresolvedClassification: unresolved,
    ruleSources: sources,
    indexes: [
      'idx_products_name',
      'idx_products_barcode',
      'idx_product_aliases_lookup',
      'idx_product_rules_effective',
      'idx_lots_product_expiry',
      'idx_lots_batch',
      'idx_lots_rack',
    ],
    search: { fuzzyFallbackLimit: 2000, defaultLimit: 50, maxLimit: 200 },
  }
}

export interface CatalogStatus {
  generatedAt: string
  storeId: string
  businessDate: string
  offline: true
  productCount: number
  activeProductCount: number
  archivedProductCount: number
  lastProductUpdatedAt: string | null
  lastRuleVerifiedAt: string | null
  lastRuleCreatedAt: string | null
  catalogVersion: string
  unresolvedClassificationCount: number
  unresolvedClassification: Array<{ id: string; skuCode: string; name: string; schedule: string | null; reason: string }>
  ruleSources: string[]
  indexes: string[]
  search: { fuzzyFallbackLimit: number; defaultLimit: number; maxLimit: number }
}

function catalogFreshness(ctx: ServiceContext, bd: string): CatalogFreshness {
  const storeId = ctx.actor.storeId
  const counts = ctx.db
    .prepare("SELECT COUNT(*) AS total, SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active, MAX(updated_at) AS lastUpdated, COALESCE(SUM(version), 0) AS versionSum FROM products WHERE store_id = ?")
    .get(storeId) as { total: number; active: number | null; lastUpdated: string | null; versionSum: number }
  const lastVerified = ctx.db.prepare('SELECT MAX(verified_at) AS v FROM product_rules WHERE store_id = ?').get(storeId) as { v: string | null }
  const unresolved = ctx.db
    .prepare(
      `SELECT COUNT(*) AS c FROM products p WHERE p.store_id = ? AND p.status = 'active' AND NOT EXISTS (
         SELECT 1 FROM product_rules r WHERE r.store_id = p.store_id AND r.product_id = p.id AND r.effective_from <= ? AND (r.effective_to IS NULL OR r.effective_to >= ?) AND r.classification_verified = 1 AND r.schedule <> 'unverified'
       )`,
    )
    .get(storeId, bd, bd) as { c: number }
  const total = Number(counts.total ?? 0)
  const active = Number(counts.active ?? 0)
  return {
    catalogVersion: `${total}:${Number(counts.versionSum ?? 0)}:${counts.lastUpdated ?? 'none'}`,
    generatedAt: ctx.now().toISOString(),
    lastProductUpdatedAt: counts.lastUpdated ?? null,
    lastRuleVerifiedAt: lastVerified.v ?? null,
    unresolvedClassificationCount: Number(unresolved.c ?? 0),
    totalProducts: total,
    activeProducts: active,
    businessDate: bd,
  }
}

export function searchProducts(ctx: ServiceContext, query: ProductSearchQuery): ProductSearchResult {
  assertPermission(ctx, 'catalog.read')
  const { limit, offset } = pagination({ limit: query.limit, offset: query.offset })
  const qRaw = String(query.q ?? '').trim()
  const status = query.status ?? 'active'
  const bd = businessDate(ctx)
  let effectiveLimit = limit
  let effectiveOffset = offset
  if (qRaw && effectiveLimit > 200) effectiveLimit = 200
  let rows: ProductRow[]
  let total: number
  let matchInfo: Map<string, { matchType: MatchType; rank: number; fuzzyDistance: number | null }>
  let fuzzyFallback = false
  if (!qRaw) {
    const direct = searchRows(ctx, { ...query, q: '' }, effectiveLimit, effectiveOffset)
    rows = direct.rows
    total = direct.total
    matchInfo = direct.matchInfo
  } else {
    // Direct match first. Pull a wider candidate window so exact identifiers can
    // be ranked before name/contains matches without dropping rows across pages.
    const candidateWindow = Math.min(Math.max((effectiveOffset + effectiveLimit) * 3, 100), 600)
    const direct = searchRows(ctx, { ...query, q: qRaw }, candidateWindow, 0)
    if (direct.total > 0) {
      const ranked = [...direct.rows].sort((a, b) => {
        const ai = direct.matchInfo.get(a.id) ?? { rank: 5, matchType: 'contains' as MatchType, fuzzyDistance: null }
        const bi = direct.matchInfo.get(b.id) ?? { rank: 5, matchType: 'contains' as MatchType, fuzzyDistance: null }
        return ai.rank - bi.rank || a.name.localeCompare(b.name) || a.id.localeCompare(b.id)
      })
      rows = ranked.slice(effectiveOffset, effectiveOffset + effectiveLimit)
      total = direct.total
      matchInfo = direct.matchInfo
    } else {
      const fuzzy = fuzzySearchRows(ctx, { ...query, q: qRaw }, limit, offset)
      rows = fuzzy.rows
      total = fuzzy.total
      matchInfo = fuzzy.matchInfo
      fuzzyFallback = true
      effectiveLimit = limit
      effectiveOffset = offset
    }
  }
  const items = decorateSearchRows(ctx, rows, matchInfo, qRaw, bd)
  // Detect barcode ambiguity over the whole result page (for barcode or alias lookup).
  const qLower = qRaw.toLowerCase()
  const looksLikeBarcode = /^[a-z0-9._-]{4,40}$/i.test(qRaw) && /\d/.test(qRaw)
  const sharedBarcode = items.some((i) => i.sharedBarcode) || (looksLikeBarcode && total > 1 && items.some((i) => i.matchType === 'barcode'))
  const ambiguousBarcode = looksLikeBarcode && items.some((i) => i.matchType === 'barcode') && (total > 1 || sharedBarcode)
  return {
    items,
    total,
    limit: effectiveLimit,
    offset: effectiveOffset,
    q: qRaw || null,
    status,
    rack: query.rack?.trim() || null,
    fuzzyFallback,
    didYouMean: fuzzyFallback ? items.map((i) => i.name) : [],
    ambiguousBarcode,
    requiresExplicitSelection: items.length > 0 && (total > 1 || sharedBarcode),
    catalog: catalogFreshness(ctx, bd),
  }
}

/** Resolve a scanned/typed code to candidate variants. Shared barcodes return all candidates with a flag. */
export function resolveBarcode(ctx: ServiceContext, code: string): { items: ProductSearchItem[]; ambiguous: boolean; requiresExplicitSelection: boolean; message: string } {
  assertPermission(ctx, 'catalog.read')
  const result = searchProducts(ctx, { q: code.trim(), status: 'active', limit: 50, offset: 0 })
  const items = result.items
  const ambiguous = items.length > 1
  let message: string
  if (items.length === 0) message = 'No product matches this barcode. Search by name, SKU or alias, or create the product first.'
  else if (ambiguous) message = `This barcode resolves to ${items.length} product variants. Confirm the intended strength, form and pack before billing.`
  else message = 'Barcode resolved to one product variant. Confirm the pack before billing.'
  return { items, ambiguous, requiresExplicitSelection: ambiguous, message }
}

/**
 * Sale-time availability snapshot for a product: dated classification plus
 * FEFO-ordered eligible lots. Read-only; the authoritative gate remains
 * inventory-core.planSaleAllocations at posting time.
 */
export function getProductAvailability(ctx: ServiceContext, productId: string) {
  assertPermission(ctx, 'catalog.read')
  const product = getProduct(ctx.db, ctx.actor.storeId, productId)
  const bd = businessDate(ctx)
  const rule = getRuleForDate(ctx.db, ctx.actor.storeId, productId, bd)
  const eligible = listEligibleLots(ctx.db, ctx.actor.storeId, productId, bd)
  const cls = classificationFor(rule)
  const units = getProductUnits(ctx.db, productId).map(mapUnitRow)
  return {
    product: mapProductRow(product),
    businessDate: bd,
    units,
    rule: rule ? mapRuleRow(rule) : null,
    unresolvedClassification: cls.unresolved,
    classificationStatus: cls.status,
    dispensingBlocked: cls.unresolved,
    dispensingBlockReason: cls.unresolved
      ? !rule
        ? 'No effective classification rule covers this business date'
        : 'Classification is unverified or schedule is unverified; pharmacist review is required'
      : null,
    totalEligibleBase: eligible.reduce((a, l) => a + l.saleable, 0),
    lots: eligible.map((l) => ({
      lotId: l.id,
      batchNo: l.batch_no,
      expiryDate: l.expiry_date,
      expiryPrecision: l.expiry_precision,
      mrpPaise: l.mrp_paise,
      packSizeBase: l.pack_size_base,
      saleableBase: l.saleable,
      rack: l.rack_display,
      landedCostMicros: l.landed_cost_micros,
    })),
  }
}
