/**
 * MD-05 — verified catalogue provenance and version history (low-level helpers).
 *
 * Every critical catalogue attribute has a provenance row: value snapshot,
 * source kind/label/ref/version, verification flag/actor/time, who recorded it
 * and when, and the import/review batch it came from. Every mutation of a
 * product or its effective-dated classification appends an immutable
 * `catalogue_product_versions` snapshot (with a diff against the previous
 * version); rollback/correction is a NEW version, never an edit of history.
 *
 * This module deliberately has no dependency on catalog.ts, so the catalogue
 * service can record provenance/history for its own writes without a cycle.
 * Higher-level import/review/rollback orchestration lives in
 * `catalogue-provenance.ts`.
 */
import { newId, toJson, fromJson, withImmediate, stableStringify, sha256Hex, type Db } from '../db'
import { notFound } from '../../shared/errors'
import { parseCompositionIngredients, canonicalStrength, normalizeCompositionText } from './composition-reference'

export const CATALOGUE_PRODUCT_FIELDS = [
  { field: 'name', column: 'name', label: 'Medicine name' },
  { field: 'brand', column: 'brand', label: 'Brand' },
  { field: 'genericName', column: 'generic_name', label: 'Generic name' },
  { field: 'strength', column: 'strength', label: 'Strength' },
  { field: 'dosageForm', column: 'dosage_form', label: 'Dosage form' },
  { field: 'route', column: 'route', label: 'Route' },
  { field: 'releaseType', column: 'release_type', label: 'Release type' },
  { field: 'manufacturer', column: 'manufacturer', label: 'Manufacturer' },
  { field: 'packSizeBase', column: 'pack_size_base', label: 'Pack size (base units)' },
  { field: 'packLabel', column: 'pack_label', label: 'Pack label' },
  { field: 'baseUnitLabel', column: 'base_unit_label', label: 'Base unit label' },
  { field: 'boxesPerCase', column: 'boxes_per_case', label: 'Boxes per case' },
  { field: 'barcode', column: 'barcode', label: 'Barcode' },
  { field: 'category', column: 'category', label: 'Category' },
  { field: 'defaultRack', column: 'default_rack', label: 'Default rack' },
  { field: 'splittable', column: 'splittable', label: 'Splittable' },
] as const

export const CATALOGUE_RULE_FIELDS = [
  { field: 'hsn', column: 'hsn', label: 'HSN' },
  { field: 'gstRateBp', column: 'gst_rate_bp', label: 'GST rate (basis points)' },
  { field: 'taxInclusive', column: 'tax_inclusive', label: 'Tax inclusive' },
  { field: 'schedule', column: 'schedule', label: 'Schedule' },
  { field: 'prescriptionRequired', column: 'prescription_required', label: 'Prescription required' },
  { field: 'storageClass', column: 'storage_class', label: 'Storage class' },
  { field: 'classificationVerified', column: 'classification_verified', label: 'Classification verified' },
] as const

export const PRODUCT_FIELD_KEYS = CATALOGUE_PRODUCT_FIELDS.map((item) => item.field) as string[]
export const CLASSIFICATION_FIELD_KEYS = CATALOGUE_RULE_FIELDS.map((item) => item.field) as string[]

/**
 * Identity/clinical extras that are as critical as the scalar columns and must never bypass
 * conflict review, per-field provenance, version snapshots or rollback:
 *  - composition — the clinical ingredient/strength facts (MD-06 substitution depends on it)
 *  - units — pack hierarchy / conversion factors (stock quantities)
 *  - aliases — supplied names / barcodes / supplier codes used for lookup
 *  - allowSharedBarcode — the explicit shared-manufacturer-barcode identity flag
 * `notes` stays non-critical free text.
 */
export const CATALOGUE_EXTRA_FIELDS = [
  { field: 'composition', label: 'Composition' },
  { field: 'units', label: 'Pack units' },
  { field: 'aliases', label: 'Aliases' },
  { field: 'allowSharedBarcode', label: 'Shared barcode allowed' },
] as const
export const EXTRA_FIELD_KEYS = CATALOGUE_EXTRA_FIELDS.map((item) => item.field) as string[]
export const CRITICAL_CATALOGUE_FIELDS = [...PRODUCT_FIELD_KEYS, ...EXTRA_FIELD_KEYS, ...CLASSIFICATION_FIELD_KEYS]
export const CATALOGUE_FIELD_LABELS: Record<string, string> = Object.fromEntries(
  [...CATALOGUE_PRODUCT_FIELDS, ...CATALOGUE_RULE_FIELDS, ...CATALOGUE_EXTRA_FIELDS].map((item) => [item.field, item.label]),
)

const EXTRA_FIELD_SET = new Set(EXTRA_FIELD_KEYS)
export function isCatalogueExtraField(field: string): boolean {
  return EXTRA_FIELD_SET.has(field)
}

/** Normalized units in canonical comparison/snapshot shape (deterministic order). */
export function catalogueUnitsFor(db: Db, productId: string): Array<{ code: string; label: string; factorToBase: number; canSell: boolean; canPurchase: boolean; isDefaultSale: boolean; isDefaultPurchase: boolean }> {
  const rows = db.prepare('SELECT code, label, factor_to_base, can_sell, can_purchase, is_default_sale, is_default_purchase FROM product_units WHERE product_id = ? ORDER BY code ASC').all(productId) as Array<Record<string, any>>
  return rows.map((u) => ({ code: u.code, label: u.label, factorToBase: Number(u.factor_to_base), canSell: Boolean(u.can_sell), canPurchase: Boolean(u.can_purchase), isDefaultSale: Boolean(u.is_default_sale), isDefaultPurchase: Boolean(u.is_default_purchase) }))
}

/** Normalized aliases in canonical comparison/snapshot shape (deterministic order). */
export function catalogueAliasesFor(db: Db, productId: string): Array<{ alias: string; kind: string }> {
  const rows = db.prepare('SELECT alias, kind FROM product_aliases WHERE product_id = ? ORDER BY kind ASC, alias ASC').all(productId) as Array<Record<string, any>>
  return rows.map((a) => ({ alias: a.alias, kind: a.kind }))
}

/** Normalize an incoming units/aliases value for conflict comparison without touching the DB. */
export function normalizeUnitsValue(value: unknown): Array<{ code: string; label: string; factorToBase: number; canSell: boolean; canPurchase: boolean; isDefaultSale: boolean; isDefaultPurchase: boolean }> {
  if (!Array.isArray(value)) return []
  return value
    .filter((item): item is Record<string, any> => Boolean(item) && typeof item === 'object')
    .map((u) => ({
      code: String(u.code ?? '').trim(),
      label: String(u.label ?? '').trim(),
      factorToBase: Number(u.factorToBase ?? 0),
      canSell: u.canSell !== false,
      canPurchase: u.canPurchase !== false,
      isDefaultSale: Boolean(u.isDefaultSale),
      isDefaultPurchase: Boolean(u.isDefaultPurchase),
    }))
    .sort((a, b) => a.code.localeCompare(b.code))
}

export function normalizeAliasesValue(value: unknown): Array<{ alias: string; kind: string }> {
  if (!Array.isArray(value)) return []
  const out: Array<{ alias: string; kind: string }> = []
  for (const item of value) {
    if (typeof item === 'string') out.push({ alias: item.trim(), kind: 'name' })
    else if (item && typeof item === 'object') {
      const obj = item as Record<string, any>
      if (typeof obj.alias === 'string' && obj.alias.trim()) out.push({ alias: obj.alias.trim(), kind: typeof obj.kind === 'string' && obj.kind.trim() ? obj.kind.trim() : 'name' })
    }
  }
  return out.sort((a, b) => a.kind.localeCompare(b.kind) || a.alias.localeCompare(b.alias))
}

/** Semantic composition signature: ingredient/strength pairs normalized + sorted, independent of JSON formatting/order. */
export function normalizeCompositionValue(value: unknown): Array<{ ingredient: string; strength: string }> {
  const parsed = parseCompositionIngredients(value)
  return parsed
    .map((item) => ({ ingredient: normalizeCompositionText(item.ingredient), strength: canonicalStrength(item.strength ?? '') }))
    .sort((a, b) => a.ingredient.localeCompare(b.ingredient) || a.strength.localeCompare(b.strength))
}

/** True when the composition semantically differs (falls back to raw JSON when nothing parseable exists). */
export function compositionChanged(before: unknown, after: unknown): boolean {
  const a = parseCompositionIngredients(before)
  const b = parseCompositionIngredients(after)
  if (a.length === 0 && b.length === 0) return stableStringify(before ?? []) !== stableStringify(after ?? [])
  return stableStringify(normalizeCompositionValue(before)) !== stableStringify(normalizeCompositionValue(after))
}

function hasSharedBarcode(db: Db, storeId: string, product: Record<string, any>): boolean {
  if (!product.barcode) return false
  const other = db.prepare('SELECT 1 FROM products WHERE store_id = ? AND barcode = ? AND id <> ? LIMIT 1').get(storeId, product.barcode, product.id)
  return Boolean(other)
}

function storedAllowSharedBarcode(db: Db, productId: string): boolean | undefined {
  const row = db.prepare("SELECT value_json FROM catalogue_field_provenance WHERE product_id = ? AND field = 'allowSharedBarcode'").get(productId) as { value_json: string } | undefined
  if (!row) return undefined
  return Boolean(fromJson<unknown>(row.value_json, false))
}

/** Current shared-barcode identity state: recorded provenance if present, else whether another product shares the barcode. */
export function currentAllowSharedBarcode(db: Db, storeId: string, product: Record<string, any>): boolean {
  return storedAllowSharedBarcode(db, product.id) ?? hasSharedBarcode(db, storeId, product)
}

/** Value of any critical catalogue attribute from the current product/rule state (extras included). */
export function catalogueFieldValue(
  db: Db,
  storeId: string,
  product: Record<string, any>,
  rule: Record<string, any> | null,
  field: string,
  allowSharedBarcodeOverride?: unknown,
): unknown {
  if (field === 'composition') return fromJson<unknown[]>(product.composition_json, [])
  if (field === 'units') return catalogueUnitsFor(db, product.id)
  if (field === 'aliases') return catalogueAliasesFor(db, product.id)
  if (field === 'allowSharedBarcode') return allowSharedBarcodeOverride !== undefined ? Boolean(allowSharedBarcodeOverride) : currentAllowSharedBarcode(db, storeId, product)
  if (CLASSIFICATION_FIELD_KEYS.includes(field)) return ruleFieldValue(rule, field)
  return productFieldValue(product, field)
}

/** Verification times may be at most this far ahead of the server clock; anything later is refused. */
export const VERIFICATION_CLOCK_SKEW_MS = 60_000

export type CatalogueChangeType = 'baseline' | 'created' | 'updated' | 'classification_added' | 'classification_corrected' | 'archived' | 'rollback'
export type CatalogueSourceKind = 'manual' | 'existing_record' | 'import' | 'signed_package' | 'correction' | 'rollback'

export interface CatalogueFieldSource {
  source?: string | null
  ref?: string | null
  version?: string | null
  verified?: boolean
  verifiedAt?: string | null
}

/** Who/what is responsible for the change being recorded (propagated to provenance + version + diff). */
export interface CatalogueChangeOrigin {
  sourceKind?: CatalogueSourceKind
  sourceLabel?: string | null
  sourceRef?: string | null
  sourceVersion?: string | null
  batchId?: string | null
  actorUserId?: string | null
  reason?: string | null
  changeType?: CatalogueChangeType
  sourceVerified?: boolean
  /** Verification time for the source's non-classification fields (clamped/validated to <= now). */
  sourceVerifiedAt?: string | null
  /** Explicit values for non-column critical extras (currently allowSharedBarcode). */
  extraValues?: Record<string, unknown>
  fieldSources?: Record<string, CatalogueFieldSource>
}

export interface ResolvedOrigin extends Required<Pick<CatalogueChangeOrigin, 'sourceKind' | 'sourceLabel' | 'actorUserId'>> {
  sourceRef: string | null
  sourceVersion: string | null
  batchId: string | null
  reason: string | null
  changeType: CatalogueChangeType | null
  sourceVerified: boolean
  sourceVerifiedAt: string | null
  extraValues: Record<string, unknown>
  fieldSources: Record<string, CatalogueFieldSource>
}

export function resolveOrigin(origin: CatalogueChangeOrigin | undefined, fallbackActor?: string | null): ResolvedOrigin {
  const kind = origin?.sourceKind ?? 'manual'
  return {
    sourceKind: kind,
    sourceLabel: (origin?.sourceLabel ?? '').trim() || (kind === 'manual' ? 'Manual entry' : kind === 'existing_record' ? 'Existing local record' : kind),
    sourceRef: origin?.sourceRef ?? null,
    sourceVersion: origin?.sourceVersion ?? null,
    batchId: origin?.batchId ?? null,
    actorUserId: origin?.actorUserId ?? fallbackActor ?? null,
    reason: origin?.reason ?? null,
    changeType: origin?.changeType ?? null,
    sourceVerified: origin?.sourceVerified !== false,
    sourceVerifiedAt: origin?.sourceVerifiedAt ?? null,
    extraValues: origin?.extraValues ?? {},
    fieldSources: origin?.fieldSources ?? {},
  }
}

export interface CatalogueRuleSnapshot {
  id: string
  effectiveFrom: string
  effectiveTo: string | null
  hsn: string
  gstRateBp: number
  taxInclusive: boolean
  schedule: string
  prescriptionRequired: boolean
  classificationVerified: boolean
  storageClass: string | null
  source: string | null
  verifiedAt: string | null
  createdBy: string | null
  createdAt: string
}

export interface CatalogueProvenanceSnapshot {
  field: string
  value: unknown
  sourceKind: string
  sourceLabel: string
  sourceRef: string | null
  sourceVersion: string | null
  verified: boolean
  verifiedBy: string | null
  verifiedAt: string | null
  recordedBy: string | null
  recordedAt: string
  batchId: string | null
}

export interface CatalogueSnapshot {
  product: {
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
    allowSharedBarcode: boolean
    status: string
    notes: string | null
    provenanceMeta: Record<string, unknown>
    version: number
    updatedAt: string
  }
  units: Array<{ code: string; label: string; factorToBase: number; canSell: boolean; canPurchase: boolean; isDefaultSale: boolean; isDefaultPurchase: boolean }>
  aliases: Array<{ alias: string; kind: string }>
  rules: CatalogueRuleSnapshot[]
  provenance: CatalogueProvenanceSnapshot[]
}

export interface CatalogueDiffEntry {
  path: string
  before: unknown
  after: unknown
}

function productFieldValue(row: Record<string, any>, field: string): unknown {
  if (field === 'splittable') return Boolean(row.splittable)
  if (field === 'packSizeBase') return Number(row.pack_size_base)
  if (field === 'boxesPerCase') return row.boxes_per_case === null || row.boxes_per_case === undefined ? null : Number(row.boxes_per_case)
  return row[CATALOGUE_PRODUCT_FIELDS.find((item) => item.field === field)?.column ?? field] ?? null
}

function ruleFieldValue(rule: Record<string, any> | null | undefined, field: string): unknown {
  if (!rule) return null
  switch (field) {
    case 'gstRateBp':
      return Number(rule.gst_rate_bp)
    case 'taxInclusive':
      return Boolean(rule.tax_inclusive)
    case 'prescriptionRequired':
      return Boolean(rule.prescription_required)
    case 'classificationVerified':
      return Boolean(rule.classification_verified)
    default:
      return rule[CATALOGUE_RULE_FIELDS.find((item) => item.field === field)?.column ?? field] ?? null
  }
}

export function readCatalogueProductRow(db: Db, storeId: string, productId: string): Record<string, any> {
  const row = db.prepare('SELECT * FROM products WHERE id = ? AND store_id = ?').get(productId, storeId) as Record<string, any> | undefined
  if (!row) throw notFound('Product')
  return row
}

export function currentRuleForDate(db: Db, storeId: string, productId: string, dateIso: string): Record<string, any> | null {
  return (
    (db
      .prepare(
        `SELECT * FROM product_rules WHERE store_id = ? AND product_id = ? AND effective_from <= ? AND (effective_to IS NULL OR effective_to >= ?) ORDER BY effective_from DESC LIMIT 1`,
      )
      .get(storeId, productId, dateIso, dateIso) as Record<string, any> | undefined) ?? null
  )
}

function storeBusinessDate(db: Db, storeId: string): string {
  const row = db.prepare('SELECT business_date FROM stores WHERE id = ?').get(storeId) as { business_date: string } | undefined
  return row?.business_date ?? new Date().toISOString().slice(0, 10)
}

export function buildCatalogueSnapshot(db: Db, storeId: string, productId: string): CatalogueSnapshot {
  const p = readCatalogueProductRow(db, storeId, productId)
  const units = db
    .prepare('SELECT code, label, factor_to_base, can_sell, can_purchase, is_default_sale, is_default_purchase FROM product_units WHERE product_id = ? ORDER BY factor_to_base ASC, code ASC')
    .all(productId) as Array<Record<string, any>>
  const aliases = db.prepare('SELECT alias, kind FROM product_aliases WHERE product_id = ? ORDER BY kind ASC, alias ASC').all(productId) as Array<Record<string, any>>
  const rules = db.prepare('SELECT * FROM product_rules WHERE store_id = ? AND product_id = ? ORDER BY effective_from ASC, created_at ASC, id ASC').all(storeId, productId) as Array<Record<string, any>>
  const provenanceRows = db.prepare('SELECT * FROM catalogue_field_provenance WHERE product_id = ? ORDER BY field ASC').all(productId) as Array<Record<string, any>>
  const allowSharedRow = provenanceRows.find((row) => row.field === 'allowSharedBarcode')
  const allowSharedBarcode = allowSharedRow ? Boolean(fromJson<unknown>(allowSharedRow.value_json, false)) : currentAllowSharedBarcode(db, storeId, p)
  return {
    product: {
      id: p.id,
      skuCode: p.sku_code,
      name: p.name,
      brand: p.brand,
      genericName: p.generic_name,
      composition: fromJson<unknown[]>(p.composition_json, []),
      strength: p.strength,
      dosageForm: p.dosage_form,
      route: p.route,
      releaseType: p.release_type,
      manufacturer: p.manufacturer,
      packSizeBase: Number(p.pack_size_base),
      packLabel: p.pack_label,
      baseUnitLabel: p.base_unit_label,
      boxesPerCase: p.boxes_per_case === null || p.boxes_per_case === undefined ? null : Number(p.boxes_per_case),
      barcode: p.barcode,
      category: p.category,
      defaultRack: p.default_rack,
      splittable: Boolean(p.splittable),
      allowSharedBarcode,
      status: p.status,
      notes: p.notes,
      provenanceMeta: fromJson<Record<string, unknown>>(p.provenance_json, {}),
      version: Number(p.version),
      updatedAt: p.updated_at,
    },
    units: units.map((u) => ({
      code: u.code,
      label: u.label,
      factorToBase: Number(u.factor_to_base),
      canSell: Boolean(u.can_sell),
      canPurchase: Boolean(u.can_purchase),
      isDefaultSale: Boolean(u.is_default_sale),
      isDefaultPurchase: Boolean(u.is_default_purchase),
    })),
    aliases: aliases.map((a) => ({ alias: a.alias, kind: a.kind })),
    rules: rules.map((r) => ({
      id: r.id,
      effectiveFrom: r.effective_from,
      effectiveTo: r.effective_to,
      hsn: r.hsn,
      gstRateBp: Number(r.gst_rate_bp),
      taxInclusive: Boolean(r.tax_inclusive),
      schedule: r.schedule,
      prescriptionRequired: Boolean(r.prescription_required),
      classificationVerified: Boolean(r.classification_verified),
      storageClass: r.storage_class,
      source: r.source,
      verifiedAt: r.verified_at,
      createdBy: r.created_by,
      createdAt: r.created_at,
    })),
    provenance: provenanceRows.map((r) => ({
      field: r.field,
      value: fromJson<unknown>(r.value_json, null),
      sourceKind: r.source_kind,
      sourceLabel: r.source_label,
      sourceRef: r.source_ref,
      sourceVersion: r.source_version,
      verified: Boolean(r.verified),
      verifiedBy: r.verified_by,
      verifiedAt: r.verified_at,
      recordedBy: r.recorded_by,
      recordedAt: r.recorded_at,
      batchId: r.batch_id,
    })),
  }
}

function jsonEqual(a: unknown, b: unknown): boolean {
  return stableStringify(a) === stableStringify(b)
}

/** Structured diff between two snapshots (field-level for product facts and each effective-dated rule). */
export function diffCatalogueSnapshots(before: CatalogueSnapshot | null, after: CatalogueSnapshot | null): CatalogueDiffEntry[] {
  const out: CatalogueDiffEntry[] = []
  if (!before) {
    if (after) {
      for (const key of Object.keys(after.product)) {
        if (['id', 'version', 'updatedAt'].includes(key)) continue
        const value = (after.product as Record<string, unknown>)[key]
        if (value !== null && value !== undefined && !(Array.isArray(value) && value.length === 0)) out.push({ path: `product.${key}`, before: null, after: value })
      }
      for (const rule of after.rules) out.push({ path: `rules[${rule.effectiveFrom}]`, before: null, after: rule })
    }
    return out
  }
  if (!after) {
    for (const key of Object.keys(before.product)) {
      if (['id', 'version', 'updatedAt'].includes(key)) continue
      const value = (before.product as Record<string, unknown>)[key]
      if (value !== null && value !== undefined && !(Array.isArray(value) && value.length === 0)) out.push({ path: `product.${key}`, before: value, after: null })
    }
    return out
  }
  for (const key of Object.keys(after.product)) {
    if (['id', 'version', 'updatedAt'].includes(key)) continue
    const a = (before.product as Record<string, unknown>)[key]
    const b = (after.product as Record<string, unknown>)[key]
    if (!jsonEqual(a, b)) out.push({ path: `product.${key}`, before: a, after: b })
  }
  if (!jsonEqual(before.units, after.units)) out.push({ path: 'units', before: before.units, after: after.units })
  if (!jsonEqual(before.aliases, after.aliases)) out.push({ path: 'aliases', before: before.aliases, after: after.aliases })
  const ruleKey = (rule: CatalogueRuleSnapshot) => `${rule.effectiveFrom}`
  const beforeRules = new Map(before.rules.map((rule) => [ruleKey(rule), rule]))
  const afterRules = new Map(after.rules.map((rule) => [ruleKey(rule), rule]))
  for (const key of [...new Set([...beforeRules.keys(), ...afterRules.keys()])].sort()) {
    const a = beforeRules.get(key)
    const b = afterRules.get(key)
    if (!a || !b) {
      out.push({ path: `rules[${key}]`, before: a ?? null, after: b ?? null })
      continue
    }
    for (const field of ['effectiveTo', 'hsn', 'gstRateBp', 'taxInclusive', 'schedule', 'prescriptionRequired', 'classificationVerified', 'storageClass', 'source', 'verifiedAt', 'id'] as const) {
      if (!jsonEqual(a[field], b[field])) out.push({ path: `rules[${key}].${field}`, before: a[field], after: b[field] })
    }
  }
  return out
}

function provenanceFieldSource(
  origin: ResolvedOrigin,
  field: string,
  now: Date,
  fallback: { verified: boolean; verifiedAt?: string | null; sourceLabel?: string | null; sourceKind?: string },
): { sourceKind: string; sourceLabel: string; sourceRef: string | null; sourceVersion: string | null; verified: boolean; verifiedBy: string | null; verifiedAt: string | null } {
  const override = origin.fieldSources[field]
  const sourceKind = override?.source ? (fallback.sourceKind ?? origin.sourceKind) : (fallback.sourceKind ?? origin.sourceKind)
  const sourceLabel = String(override?.source ?? fallback.sourceLabel ?? origin.sourceLabel ?? '').trim() || origin.sourceLabel || 'Unknown source'
  const verified = override?.verified ?? fallback.verified
  const verifiedAt = verified ? (override?.verifiedAt ?? fallback.verifiedAt ?? now.toISOString()) : null
  return {
    sourceKind,
    sourceLabel,
    sourceRef: override?.ref ?? origin.sourceRef ?? null,
    sourceVersion: override?.version ?? origin.sourceVersion ?? null,
    verified,
    verifiedBy: verified ? origin.actorUserId : null,
    verifiedAt,
  }
}

/**
 * Upsert provenance for the given critical fields from the CURRENT product + current
 * effective-dated rule. Product fields take the origin's source/verification; classification
 * fields are always tied to the rule's own `classification_verified`/`verified_at`/`source`
 * (an unverified rule can never present itself as verified proof).
 */
export function recordProductProvenance(
  db: Db,
  input: { storeId: string; productId: string; origin?: CatalogueChangeOrigin; fields: string[]; now: Date; sourceKindOverride?: CatalogueSourceKind },
): void {
  const product = readCatalogueProductRow(db, input.storeId, input.productId)
  const origin = resolveOrigin(input.origin)
  const bd = storeBusinessDate(db, input.storeId)
  const rule = currentRuleForDate(db, input.storeId, input.productId, bd)
  const nowIso = input.now.toISOString()
  const upsert = db.prepare(
    `INSERT INTO catalogue_field_provenance (id, store_id, product_id, field, value_json, source_kind, source_label, source_ref, source_version,
       verified, verified_by, verified_at, recorded_by, recorded_at, batch_id, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(product_id, field) DO UPDATE SET
       value_json = excluded.value_json, source_kind = excluded.source_kind, source_label = excluded.source_label,
       source_ref = excluded.source_ref, source_version = excluded.source_version, verified = excluded.verified,
       verified_by = excluded.verified_by, verified_at = excluded.verified_at, recorded_by = excluded.recorded_by,
       recorded_at = excluded.recorded_at, batch_id = excluded.batch_id, updated_at = excluded.updated_at`,
  )
  for (const field of input.fields) {
    if (!CRITICAL_CATALOGUE_FIELDS.includes(field)) continue
    const isClassification = CLASSIFICATION_FIELD_KEYS.includes(field)
    if (isClassification) {
      const value = rule ? ruleFieldValue(rule, field) : null
      const verified = Boolean(rule && rule.classification_verified && rule.source)
      const meta = provenanceFieldSource(origin, field, input.now, {
        verified,
        verifiedAt: rule?.verified_at ?? null,
        sourceLabel: rule?.source ?? origin.sourceLabel,
        sourceKind: input.sourceKindOverride ?? origin.sourceKind,
      })
      upsert.run(
        newId(), input.storeId, input.productId, field, toJson(value),
        input.sourceKindOverride ?? origin.sourceKind, meta.sourceLabel, meta.sourceRef ?? origin.sourceRef, meta.sourceVersion,
        verified ? 1 : 0, verified ? (origin.actorUserId ?? rule?.created_by ?? null) : null, verified ? (rule?.verified_at ?? nowIso) : null,
        origin.actorUserId, nowIso, origin.batchId, nowIso,
      )
    } else {
      const value = catalogueFieldValue(db, input.storeId, product, rule, field, origin.extraValues[field])
      const meta = provenanceFieldSource(origin, field, input.now, {
        verified: origin.sourceKind === 'manual' || origin.sourceKind === 'existing_record' || origin.sourceKind === 'rollback' || origin.sourceKind === 'correction' ? true : origin.sourceVerified,
        verifiedAt: origin.sourceVerifiedAt ?? nowIso,
        sourceLabel: origin.sourceLabel,
        sourceKind: input.sourceKindOverride ?? origin.sourceKind,
      })
      upsert.run(
        newId(), input.storeId, input.productId, field, toJson(value),
        input.sourceKindOverride ?? origin.sourceKind, meta.sourceLabel, meta.sourceRef ?? origin.sourceRef, meta.sourceVersion,
        meta.verified ? 1 : 0, meta.verifiedBy, meta.verifiedAt, origin.actorUserId, nowIso, origin.batchId, nowIso,
      )
    }
  }
}

/** Record a provenance row exactly as captured (used by rollback restore). */
export function writeProvenanceSnapshot(
  db: Db,
  input: { storeId: string; productId: string; field: string; value: unknown; sourceKind: string; sourceLabel: string; sourceRef?: string | null; sourceVersion?: string | null; verified: boolean; verifiedBy?: string | null; verifiedAt?: string | null; recordedBy?: string | null; recordedAt: string; batchId?: string | null; updatedAt: string },
): void {
  db.prepare(
    `INSERT INTO catalogue_field_provenance (id, store_id, product_id, field, value_json, source_kind, source_label, source_ref, source_version,
       verified, verified_by, verified_at, recorded_by, recorded_at, batch_id, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(product_id, field) DO UPDATE SET value_json = excluded.value_json, source_kind = excluded.source_kind,
       source_label = excluded.source_label, source_ref = excluded.source_ref, source_version = excluded.source_version,
       verified = excluded.verified, verified_by = excluded.verified_by, verified_at = excluded.verified_at,
       recorded_by = excluded.recorded_by, recorded_at = excluded.recorded_at, batch_id = excluded.batch_id, updated_at = excluded.updated_at`,
  ).run(
    newId(), input.storeId, input.productId, input.field, toJson(input.value), input.sourceKind, input.sourceLabel,
    input.sourceRef ?? null, input.sourceVersion ?? null, input.verified ? 1 : 0, input.verifiedBy ?? null, input.verifiedAt ?? null,
    input.recordedBy ?? null, input.recordedAt, input.batchId ?? null, input.updatedAt,
  )
}

export interface RecordedVersion {
  version: number
  changeType: CatalogueChangeType
  diff: CatalogueDiffEntry[]
  snapshot: CatalogueSnapshot
}

/** Append one immutable version snapshot (products.version must already be the new version). */
export function recordCatalogueVersion(
  db: Db,
  input: { storeId: string; productId: string; changeType: CatalogueChangeType; origin?: CatalogueChangeOrigin; now: Date; restoredFromVersion?: number | null },
): RecordedVersion {
  const snapshot = buildCatalogueSnapshot(db, input.storeId, input.productId)
  const origin = resolveOrigin(input.origin)
  const previous = db
    .prepare('SELECT snapshot_json FROM catalogue_product_versions WHERE product_id = ? ORDER BY version DESC LIMIT 1')
    .get(input.productId) as { snapshot_json: string } | undefined
  const previousSnapshot = previous ? fromJson<CatalogueSnapshot | null>(previous.snapshot_json, null) : null
  const diff = diffCatalogueSnapshots(previousSnapshot, snapshot)
  const changeType = input.changeType
  db.prepare(
    `INSERT INTO catalogue_product_versions (id, store_id, product_id, version, change_type, source_kind, source_label, source_ref, source_version,
       batch_id, actor_user_id, reason, restored_from_version, snapshot_json, diff_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    newId(), input.storeId, input.productId, snapshot.product.version, changeType, origin.sourceKind, origin.sourceLabel,
    origin.sourceRef, origin.sourceVersion, origin.batchId, origin.actorUserId, origin.reason, input.restoredFromVersion ?? null,
    toJson(snapshot), toJson(diff), input.now.toISOString(),
  )
  return { version: snapshot.product.version, changeType, diff, snapshot }
}

/**
 * Idempotent lazy history/provenance backfill for products that existed before v16
 * (seed/demo data and pre-upgrade rows): establishes a `baseline` snapshot at the
 * product's current version and fills missing provenance from the stored record,
 * the current rule and any legacy `provenance_json` source markers. Never overwrites
 * provenance/history that already exists.
 */
export function ensureProductHistory(db: Db, storeId: string, productId: string, now: Date): { baselined: boolean } {
  return withImmediate(db, () => {
    const product = readCatalogueProductRow(db, storeId, productId)
    const existingVersions = Number((db.prepare('SELECT COUNT(*) AS c FROM catalogue_product_versions WHERE product_id = ?').get(productId) as { c: number }).c)
    const existingProv = Number((db.prepare('SELECT COUNT(*) AS c FROM catalogue_field_provenance WHERE product_id = ?').get(productId) as { c: number }).c)
    const bd = storeBusinessDate(db, storeId)
    const rule = currentRuleForDate(db, storeId, productId, bd)
    const meta = fromJson<Record<string, any>>(product.provenance_json, {})
    const legacySource = typeof meta.source === 'string' && meta.source.trim() ? meta.source.trim() : null
    const baseSource = legacySource ?? (rule?.source as string | null) ?? 'Existing local record'
    const nowIso = now.toISOString()
    if (existingProv < CRITICAL_CATALOGUE_FIELDS.length) {
      const present = new Set((db.prepare('SELECT field FROM catalogue_field_provenance WHERE product_id = ?').all(productId) as Array<{ field: string }>).map((row) => row.field))
      for (const field of CRITICAL_CATALOGUE_FIELDS) {
        if (present.has(field)) continue
        const isClassification = CLASSIFICATION_FIELD_KEYS.includes(field)
        const perField = meta[field] && typeof meta[field] === 'object' ? (meta[field] as Record<string, any>) : null
        if (isClassification) {
          const verified = Boolean(rule && rule.classification_verified && rule.source)
          writeProvenanceSnapshot(db, {
            storeId, productId, field,
            value: rule ? ruleFieldValue(rule, field) : null,
            sourceKind: 'existing_record',
            sourceLabel: (rule?.source as string | null) ?? baseSource,
            sourceVersion: null,
            verified,
            verifiedAt: (rule?.verified_at as string | null) ?? null,
            recordedAt: (rule?.created_at as string | null) ?? product.created_at ?? nowIso,
            updatedAt: nowIso,
            verifiedBy: verified ? (rule?.created_by as string | null) ?? null : null,
          })
        } else {
          const verifiedAt = typeof perField?.verifiedAt === 'string' ? perField.verifiedAt : null
          writeProvenanceSnapshot(db, {
            storeId, productId, field,
            value: catalogueFieldValue(db, storeId, product, rule, field),
            sourceKind: 'existing_record',
            sourceLabel: (typeof perField?.source === 'string' && perField.source.trim() ? perField.source.trim() : baseSource) ?? baseSource,
            sourceVersion: typeof perField?.version === 'string' ? perField.version : null,
            verified: true,
            verifiedAt: verifiedAt ?? (product.updated_at as string | null) ?? nowIso,
            recordedAt: product.created_at ?? nowIso,
            updatedAt: nowIso,
          })
        }
      }
    }
    // The baseline snapshot is built AFTER provenance is filled so version 1 carries the same per-field sources as the live view.
    if (existingVersions === 0) {
      const snapshot = buildCatalogueSnapshot(db, storeId, productId)
      db.prepare(
        `INSERT INTO catalogue_product_versions (id, store_id, product_id, version, change_type, source_kind, source_label, source_ref, source_version,
           batch_id, actor_user_id, reason, restored_from_version, snapshot_json, diff_json, created_at)
         VALUES (?, ?, ?, ?, 'baseline', 'existing_record', ?, NULL, NULL, NULL, NULL, ?, NULL, ?, '[]', ?)`,
      ).run(newId(), storeId, productId, snapshot.product.version, baseSource, 'Baseline established from the stored record before MD-05 history existed', toJson(snapshot), product.created_at ?? now.toISOString())
    }
    return { baselined: existingVersions === 0 }
  })
}

/** Stable hash of a source payload (batch duplicate/version conflict detection). */
export function catalogueContentHash(value: unknown): string {
  return sha256Hex(stableStringify(value))
}
