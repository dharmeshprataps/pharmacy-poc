/**
 * MD-05 — verified catalogue provenance and versioned updates (orchestration).
 *
 *  - `importCatalogueFeed`: owner-imported, versioned source batch (JSON rows).
 *  - `importSignedCataloguePackage`: a signed `.phup` catalogue package (reuses the
 *    SYS-15 Ed25519 envelope/trust anchors + compatibility validation); duplicate
 *    package/version, stale version and malformed rows are refused.
 *  - `list/approve/rejectCatalogueReviews`: pharmacist/owner reviewer workflow for
 *    new variants, conflicts and unverified restrictions. Unverified records are held
 *    and can never be approved as OTC without an explicit verified source; approving
 *    an unverified new variant creates it with an `unverified` (prescription-required)
 *    rule, never as permitted OTC.
 *  - `getProductProvenance`, `getProductVersion`, `rollbackProductVersion`: per-field
 *    source/version/verification history, immutable snapshots with diffs, and a
 *    versioned rollback (a new version; prior versions/sale snapshots are untouched).
 */
import { readFileSync } from 'node:fs'
import { newId, fromJson, toJson, withImmediate, stableStringify, type Db } from '../db'
import type { Actor, ServiceContext } from '../context'
import { assertPermission, businessDate } from '../context'
import { badRequest, conflict, notFound, AppError } from '../../shared/errors'
import { writeAudit } from '../audit'
import { getProduct } from './inventory-core'
import {
  SCHEDULES,
  applyCatalogueRuleUpdate,
  assertProductReferenced,
  createProduct,
  updateProduct,
  type ProductInput,
  type RuleInput,
} from './catalog'
import {
  CATALOGUE_FIELD_LABELS,
  CATALOGUE_PRODUCT_FIELDS,
  CLASSIFICATION_FIELD_KEYS,
  CRITICAL_CATALOGUE_FIELDS,
  EXTRA_FIELD_KEYS,
  PRODUCT_FIELD_KEYS,
  VERIFICATION_CLOCK_SKEW_MS,
  buildCatalogueSnapshot,
  catalogueAliasesFor,
  catalogueContentHash,
  catalogueUnitsFor,
  compositionChanged,
  currentAllowSharedBarcode,
  currentRuleForDate,
  normalizeAliasesValue,
  normalizeUnitsValue,
  diffCatalogueSnapshots,
  ensureProductHistory,
  readCatalogueProductRow,
  recordCatalogueVersion,
  recordProductProvenance,
  writeProvenanceSnapshot,
  type CatalogueChangeOrigin,
  type CatalogueDiffEntry,
  type CatalogueSnapshot,
} from './catalogue-history'
import {
  UpdatePackageError,
  compareUpdateVersions,
  parseUpdatePackage,
  validateUpdateCompatibility,
  type ParsedUpdatePackage,
} from './update-package'
import { MIGRATIONS } from '../migrations'

// ─────────────────────────────── types / helpers ────────────────────────────

export interface CatalogueSourceInput {
  label?: string
  ref?: string | null
  version?: string
  verified?: boolean
  verifiedAt?: string | null
}

interface NormalizedSource {
  label: string
  ref: string | null
  version: string
  verified: boolean
  verifiedAt: string | null
}

interface NormalizedRow {
  rowNo: number
  skuCode: string
  product: Record<string, unknown> | null
  rule: Record<string, unknown> | null
  fieldSources: Record<string, { source?: string; ref?: string | null; version?: string | null; verified?: boolean; verifiedAt?: string | null }>
  note: string | null
  source: Partial<NormalizedSource>
}

export interface CatalogueRowRejection {
  rowNo: number
  skuCode: string | null
  code: string
  message: string
  errors: string[]
}

interface BatchRow {
  id: string
  store_id: string
  batch_no: string
  source_kind: 'manual_feed' | 'signed_package'
  source_label: string
  source_ref: string | null
  source_version: string
  package_id: string | null
  package_version: string | null
  package_sha256: string | null
  content_hash: string
  received_by: string | null
  received_at: string
  applied_at: string | null
  status: string
  rows_total: number
  rows_applied: number
  rows_rejected: number
  rows_held: number
  rejected_rows_json: string
  summary_json: string
}

interface ReviewRow {
  id: string
  store_id: string
  batch_id: string
  row_no: number
  sku_code: string
  review_kind: 'new_variant' | 'conflict' | 'unverified' | 'changed_restriction'
  proposed_json: string
  conflicts_json: string
  status: 'pending' | 'approved' | 'rejected'
  decision_by: string | null
  decided_at: string | null
  decision_note: string | null
  applied_product_id: string | null
  created_at: string
  updated_at: string
}

const VERSION_RE = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const PRODUCT_EXTRA_KEYS = new Set(['composition', 'notes', 'units', 'aliases', 'allowSharedBarcode'])
const ROW_KEYS = new Set(['skuCode', 'product', 'rule', 'fieldSources', 'note', 'source'])
const RULE_KEYS = new Set(['effectiveFrom', 'effectiveTo', 'hsn', 'gstRateBp', 'taxInclusive', 'schedule', 'prescriptionRequired', 'classificationVerified', 'storageClass', 'source', 'verifiedAt', 'correction'])
const SOURCE_KEYS = new Set(['label', 'ref', 'version', 'verified', 'verifiedAt'])

function isObject(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function reqString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function normalizeFeedSource(input: CatalogueSourceInput, batchVersion: string): NormalizedSource {
  return {
    label: reqString(input.label) ?? 'Authorised catalogue feed',
    ref: reqString(input.ref),
    version: reqString(input.version) ?? batchVersion,
    verified: input.verified === true,
    verifiedAt: typeof input.verifiedAt === 'string' && input.verifiedAt.trim() ? input.verifiedAt.trim() : null,
  }
}

/** Per-row structural validation. Returns normalized row or a list of malformed-field errors (row rejected, never applied). */
/** Non-future verification time guard: returns an error text (row rejection) or null when acceptable. */
function verificationTimeError(value: unknown, now: Date, fieldName: string): string | null {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) return `${fieldName} must be an ISO timestamp when provided`
  if (Date.parse(value) > now.getTime() + VERIFICATION_CLOCK_SKEW_MS) return `${fieldName} cannot be in the future`
  return null
}

/** Parse and validate a source-level verification time; throws 400 for malformed/future values, clamps skew to now. */
function checkVerificationTime(value: unknown, now: Date, fieldName = 'verifiedAt'): string | null {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) throw badRequest('VALIDATION_ERROR', `${fieldName} must be an ISO timestamp`)
  const ms = Date.parse(value)
  if (ms > now.getTime() + VERIFICATION_CLOCK_SKEW_MS) throw badRequest('VERIFICATION_TIME_IN_FUTURE', `${fieldName} cannot be in the future`, { verifiedAt: value, now: now.toISOString() })
  return new Date(Math.min(ms, now.getTime())).toISOString()
}

function validateRawRow(raw: unknown, rowNo: number, batchSource: NormalizedSource, now: Date): { ok: true; row: NormalizedRow } | { ok: false; rejection: CatalogueRowRejection } {
  const errors: string[] = []
  const reject = (code = 'MALFORMED_SOURCE_RECORD', message = 'Malformed catalogue source record'): { ok: false; rejection: CatalogueRowRejection } => ({
    ok: false,
    rejection: { rowNo, skuCode: isObject(raw) && typeof raw.skuCode === 'string' ? raw.skuCode : null, code, message, errors },
  })
  if (!isObject(raw)) {
    errors.push('row must be an object')
    return reject()
  }
  for (const key of Object.keys(raw)) if (!ROW_KEYS.has(key)) errors.push(`unknown field: ${key}`)
  const skuCode = reqString(raw.skuCode)?.toUpperCase() ?? null
  if (!skuCode) errors.push('skuCode is required')
  else if (skuCode.length > 60) errors.push('skuCode is too long (max 60)')

  let product: Record<string, unknown> | null = null
  if (raw.product !== undefined) {
    if (!isObject(raw.product)) errors.push('product must be an object')
    else {
      product = {}
      for (const [key, value] of Object.entries(raw.product)) {
        if (PRODUCT_FIELD_KEYS.includes(key) || PRODUCT_EXTRA_KEYS.has(key)) {
          if (value !== undefined) product[key] = value
        } else {
          errors.push(`product.${key} is not an importable field`)
        }
      }
      for (const field of ['name', 'brand', 'genericName', 'strength', 'dosageForm', 'route', 'releaseType', 'manufacturer', 'packLabel', 'baseUnitLabel', 'barcode', 'category', 'defaultRack'] as const) {
        if (product[field] !== undefined && product[field] !== null && typeof product[field] !== 'string') errors.push(`product.${field} must be a string or null`)
      }
      if (product.name !== undefined && (typeof product.name !== 'string' || product.name.trim().length < 2)) errors.push('product.name must be at least 2 characters')
      if (product.packSizeBase !== undefined && (!Number.isInteger(product.packSizeBase) || Number(product.packSizeBase) < 1)) errors.push('product.packSizeBase must be a positive integer')
      if (product.boxesPerCase !== undefined && product.boxesPerCase !== null && (!Number.isInteger(product.boxesPerCase) || Number(product.boxesPerCase) < 1)) errors.push('product.boxesPerCase must be a positive integer or null')
      if (product.splittable !== undefined && typeof product.splittable !== 'boolean') errors.push('product.splittable must be boolean')
      if (product.units !== undefined && !Array.isArray(product.units)) errors.push('product.units must be an array')
      if (product.aliases !== undefined && !Array.isArray(product.aliases)) errors.push('product.aliases must be an array')
      // MD-05 critical extras: composition / units / aliases / allowSharedBarcode are conflict-checked & versioned.
      if (product.composition !== undefined && !Array.isArray(product.composition)) errors.push('product.composition must be an array')
      if (product.allowSharedBarcode !== undefined && typeof product.allowSharedBarcode !== 'boolean') errors.push('product.allowSharedBarcode must be boolean')
      if (Array.isArray(product.aliases)) {
        for (const [index, alias] of product.aliases.entries()) {
          if (typeof alias === 'string') {
            if (!alias.trim() || alias.length > 120) errors.push(`product.aliases[${index}] must be 1–120 characters`)
          } else if (isObject(alias)) {
            if (typeof alias.alias !== 'string' || !alias.alias.trim()) errors.push(`product.aliases[${index}].alias is required`)
            if (alias.kind !== undefined && !['name', 'barcode', 'supplier_code'].includes(alias.kind)) errors.push(`product.aliases[${index}].kind is invalid`)
          } else errors.push(`product.aliases[${index}] must be a string or {alias, kind}`)
        }
      }
      if (Array.isArray(product.units)) {
        for (const [index, unit] of product.units.entries()) {
          if (!isObject(unit)) {
            errors.push(`product.units[${index}] must be an object`)
            continue
          }
          if (typeof unit.code !== 'string' || !unit.code.trim()) errors.push(`product.units[${index}].code is required`)
          if (typeof unit.label !== 'string' || !unit.label.trim()) errors.push(`product.units[${index}].label is required`)
          if (!Number.isInteger(unit.factorToBase) || Number(unit.factorToBase) < 1) errors.push(`product.units[${index}].factorToBase must be a positive integer`)
          for (const flag of ['canSell', 'canPurchase', 'isDefaultSale', 'isDefaultPurchase'] as const) {
            if (unit[flag] !== undefined && typeof unit[flag] !== 'boolean') errors.push(`product.units[${index}].${flag} must be boolean`)
          }
        }
      }
    }
  }

  let rule: Record<string, unknown> | null = null
  if (raw.rule !== undefined && raw.rule !== null) {
    if (!isObject(raw.rule)) errors.push('rule must be an object')
    else {
      rule = {}
      for (const [key, value] of Object.entries(raw.rule)) {
        if (RULE_KEYS.has(key)) {
          if (value !== undefined) rule[key] = value
        } else errors.push(`rule.${key} is not an importable classification field`)
      }
      if (!/^\d{4,8}$/.test(String(rule.hsn ?? ''))) errors.push('rule.hsn must be a 4–8 digit code')
      if (!Number.isInteger(rule.gstRateBp) || Number(rule.gstRateBp) < 0 || Number(rule.gstRateBp) > 10000) errors.push('rule.gstRateBp must be an integer 0..10000')
      if (!SCHEDULES.includes(rule.schedule as never)) errors.push(`rule.schedule must be one of: ${SCHEDULES.join(', ')}`)
      for (const dateField of ['effectiveFrom', 'effectiveTo'] as const) {
        if (rule[dateField] !== undefined && rule[dateField] !== null && (typeof rule[dateField] !== 'string' || !ISO_DATE_RE.test(rule[dateField] as string))) errors.push(`rule.${dateField} must be YYYY-MM-DD`)
      }
      if (rule.effectiveTo && rule.effectiveFrom && String(rule.effectiveTo) < String(rule.effectiveFrom)) errors.push('rule.effectiveTo must be on or after effectiveFrom')
      for (const flag of ['taxInclusive', 'prescriptionRequired', 'classificationVerified', 'correction'] as const) {
        if (rule[flag] !== undefined && typeof rule[flag] !== 'boolean') errors.push(`rule.${flag} must be boolean`)
      }
      const ruleVerifiedError = verificationTimeError(rule.verifiedAt, now, 'rule.verifiedAt')
      if (ruleVerifiedError) errors.push(ruleVerifiedError)
    }
  }
  if (product === null && rule === null) errors.push('a row must carry product fields and/or a classification rule')

  let fieldSources: NormalizedRow['fieldSources'] = {}
  if (raw.fieldSources !== undefined) {
    if (!isObject(raw.fieldSources)) errors.push('fieldSources must be an object')
    else {
      for (const [field, value] of Object.entries(raw.fieldSources)) {
        if (!CRITICAL_CATALOGUE_FIELDS.includes(field)) {
          errors.push(`fieldSources.${field} is not a critical catalogue field`)
          continue
        }
        if (!isObject(value)) {
          errors.push(`fieldSources.${field} must be an object`)
          continue
        }
        for (const key of Object.keys(value)) if (!['source', 'ref', 'version', 'verified', 'verifiedAt'].includes(key)) errors.push(`fieldSources.${field}.${key} is not supported`)
        if (value.source !== undefined && (typeof value.source !== 'string' || !value.source.trim())) errors.push(`fieldSources.${field}.source must be a non-empty string`)
        if (value.verified !== undefined && typeof value.verified !== 'boolean') errors.push(`fieldSources.${field}.verified must be boolean`)
        const fsVerifiedError = verificationTimeError(value.verifiedAt, now, `fieldSources.${field}.verifiedAt`)
        if (fsVerifiedError) errors.push(fsVerifiedError)
        fieldSources[field] = {
          source: typeof value.source === 'string' ? value.source.trim() : undefined,
          ref: typeof value.ref === 'string' ? value.ref.trim() : value.ref === null ? null : undefined,
          version: typeof value.version === 'string' ? value.version.trim() : value.version === null ? null : undefined,
          verified: typeof value.verified === 'boolean' ? value.verified : undefined,
          verifiedAt: typeof value.verifiedAt === 'string' ? value.verifiedAt : undefined,
        }
      }
    }
  }

  let source: Partial<NormalizedSource> = {}
  if (raw.source !== undefined) {
    if (!isObject(raw.source)) errors.push('source must be an object')
    else {
      for (const key of Object.keys(raw.source)) if (!SOURCE_KEYS.has(key)) errors.push(`source.${key} is not supported`)
      const srcVerifiedError = verificationTimeError(raw.source.verifiedAt, now, 'source.verifiedAt')
      if (srcVerifiedError) errors.push(srcVerifiedError)
      source = {
        ...(reqString(raw.source.label) ? { label: reqString(raw.source.label)! } : {}),
        ...(raw.source.ref !== undefined ? { ref: reqString(raw.source.ref) } : {}),
        ...(reqString(raw.source.version) ? { version: reqString(raw.source.version)! } : {}),
        ...(typeof raw.source.verified === 'boolean' ? { verified: raw.source.verified } : {}),
        ...(typeof raw.source.verifiedAt === 'string' ? { verifiedAt: raw.source.verifiedAt } : {}),
      }
    }
  }

  if (errors.length > 0) return reject()
  return {
    ok: true,
    row: { rowNo, skuCode: skuCode!, product, rule, fieldSources, note: reqString(raw.note)?.slice(0, 500) ?? null, source },
  }
}

function ruleClaimVerified(rule: Record<string, unknown> | null): boolean {
  return Boolean(rule && rule.classificationVerified === true && typeof rule.source === 'string' && rule.source.trim())
}

function ruleForInput(rule: Record<string, unknown>, extra?: { source?: string; verifiedAt?: string }): RuleInput {
  const out: Record<string, unknown> = { ...rule }
  delete out.correction
  if (extra?.source !== undefined) {
    out.source = extra.source
    out.classificationVerified = true
  }
  if (extra?.verifiedAt !== undefined) out.verifiedAt = extra.verifiedAt
  return out as unknown as RuleInput
}

/** Unverified classification is never applied as-is: it becomes an `unverified` (Rx-only) rule. */
function heldUnverifiedRule(rule: Record<string, unknown>): RuleInput {
  const out = ruleForInput(rule)
  return {
    ...out,
    schedule: 'unverified',
    prescriptionRequired: true,
    classificationVerified: false,
    source: typeof out.source === 'string' && out.source.trim() ? out.source : 'Unverified source — held for review',
  }
}

function productProposalFrom(row: NormalizedRow): Record<string, unknown> {
  const p = row.product ?? {}
  const out: Record<string, unknown> = {}
  for (const field of [...PRODUCT_FIELD_KEYS, ...Array.from(PRODUCT_EXTRA_KEYS)]) {
    if (p[field] !== undefined) out[field] = p[field]
  }
  return out
}

function clampSourceVerifiedAt(value: string | null | undefined, now: Date): string | null {
  if (!value) return null
  const ms = Date.parse(value)
  if (Number.isNaN(ms)) return null
  return new Date(Math.min(ms, now.getTime())).toISOString()
}

function rowSourceFor(row: NormalizedRow, batchSource: NormalizedSource, now: Date): NormalizedSource {
  const merged = { ...batchSource, ...row.source, label: row.source.label ?? batchSource.label, ref: row.source.ref !== undefined ? row.source.ref : batchSource.ref, version: row.source.version ?? batchSource.version, verified: row.source.verified ?? batchSource.verified }
  return { ...merged, verifiedAt: clampSourceVerifiedAt(merged.verifiedAt, now) }
}

function rowOrigin(row: NormalizedRow, batch: BatchRow, source: NormalizedSource, actorUserId: string, now: Date, changeType?: CatalogueChangeOrigin['changeType']): CatalogueChangeOrigin {
  return {
    sourceKind: batch.source_kind === 'signed_package' ? 'signed_package' : 'import',
    sourceLabel: source.label,
    sourceRef: source.ref ?? batch.source_ref,
    sourceVersion: source.version ?? batch.source_version,
    batchId: batch.id,
    actorUserId,
    sourceVerified: source.verified === true,
    sourceVerifiedAt: source.verifiedAt ?? null,
    reason: row.note ?? null,
    extraValues: row.product && row.product.allowSharedBarcode !== undefined ? { allowSharedBarcode: Boolean(row.product.allowSharedBarcode) } : undefined,
    fieldSources: row.fieldSources,
    ...(changeType ? { changeType } : {}),
  }
}

function nextBatchNo(db: Db, storeId: string): string {
  const count = Number((db.prepare('SELECT COUNT(*) AS c FROM catalogue_import_batches WHERE store_id = ?').get(storeId) as { c: number }).c)
  let n = count + 1
  for (;;) {
    const candidate = `CB-${String(n).padStart(4, '0')}`
    const exists = db.prepare('SELECT 1 FROM catalogue_import_batches WHERE store_id = ? AND batch_no = ?').get(storeId, candidate)
    if (!exists) return candidate
    n += 1
  }
}

function mapReview(row: ReviewRow): Record<string, unknown> {
  return {
    id: row.id,
    batchId: row.batch_id,
    rowNo: Number(row.row_no),
    skuCode: row.sku_code,
    reviewKind: row.review_kind,
    proposal: fromJson<Record<string, unknown>>(row.proposed_json, {}),
    conflicts: fromJson<unknown[]>(row.conflicts_json, []),
    status: row.status,
    decisionBy: row.decision_by,
    decidedAt: row.decided_at,
    decisionNote: row.decision_note,
    appliedProductId: row.applied_product_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function reviewCounts(db: Db, batchId: string): { pending: number; approved: number; rejected: number } {
  const rows = db.prepare('SELECT status, COUNT(*) AS c FROM catalogue_review_items WHERE batch_id = ? GROUP BY status').all(batchId) as Array<{ status: string; c: number }>
  const out = { pending: 0, approved: 0, rejected: 0 }
  for (const row of rows) if (row.status in out) out[row.status as keyof typeof out] = Number(row.c)
  return out
}

/** Recompute batch status/counts from the recorded applied rows, rejected rows and review decisions. */
function refreshBatch(db: Db, batchId: string, now: Date): BatchRow {
  const batch = db.prepare('SELECT * FROM catalogue_import_batches WHERE id = ?').get(batchId) as unknown as BatchRow | undefined
  if (!batch) throw notFound('Catalogue import batch')
  const summary = fromJson<{ appliedRows?: unknown[]; unchangedRows?: unknown[] }>(batch.summary_json, {})
  const rejectedRows = fromJson<unknown[]>(batch.rejected_rows_json, [])
  const counts = reviewCounts(db, batchId)
  const rowsApplied = (summary.appliedRows?.length ?? 0) + counts.approved
  const rowsUnchanged = summary.unchangedRows?.length ?? 0
  const rowsRejected = rejectedRows.length + counts.rejected
  const rowsHeld = counts.pending
  const appliedOrUnchanged = rowsApplied + rowsUnchanged
  let status: 'applied' | 'partially_applied' | 'awaiting_review' | 'rejected'
  if (rowsHeld > 0) status = appliedOrUnchanged > 0 ? 'partially_applied' : 'awaiting_review'
  else if (rowsRejected > 0) status = appliedOrUnchanged > 0 ? 'partially_applied' : 'rejected'
  else status = 'applied'
  db.prepare('UPDATE catalogue_import_batches SET status = ?, rows_applied = ?, rows_rejected = ?, rows_held = ?, applied_at = ? WHERE id = ?').run(
    status, rowsApplied, rowsRejected, rowsHeld, appliedOrUnchanged > 0 ? batch.applied_at ?? now.toISOString() : null, batchId,
  )
  return db.prepare('SELECT * FROM catalogue_import_batches WHERE id = ?').get(batchId) as unknown as BatchRow
}

function batchVerifiedAt(db: Db, batchId: string): string | null {
  const row = db.prepare('SELECT MAX(verified_at) AS at FROM catalogue_field_provenance WHERE batch_id = ? AND verified = 1').get(batchId) as { at: string | null } | undefined
  return row?.at ?? null
}

function mapBatch(db: Db, batch: BatchRow): Record<string, unknown> {
  return {
    id: batch.id,
    batchNo: batch.batch_no,
    sourceKind: batch.source_kind,
    sourceLabel: batch.source_label,
    sourceRef: batch.source_ref,
    sourceVersion: batch.source_version,
    packageId: batch.package_id,
    packageVersion: batch.package_version,
    packageSha256: batch.package_sha256,
    status: batch.status,
    rowsTotal: Number(batch.rows_total),
    rowsApplied: Number(batch.rows_applied),
    rowsRejected: Number(batch.rows_rejected),
    rowsHeld: Number(batch.rows_held),
    rejectedRows: fromJson<unknown[]>(batch.rejected_rows_json, []),
    summary: fromJson<Record<string, unknown>>(batch.summary_json, {}),
    reviewCounts: reviewCounts(db, batch.id),
    receivedBy: batch.received_by,
    receivedAt: batch.received_at,
    appliedAt: batch.applied_at,
    verifiedAt: batchVerifiedAt(db, batch.id),
    contentHash: batch.content_hash,
  }
}

export function getCatalogueBatch(ctx: ServiceContext, batchId: string): Record<string, unknown> {
  assertPermission(ctx, 'catalog.read')
  const db = ctx.db
  const batch = db.prepare('SELECT * FROM catalogue_import_batches WHERE id = ? AND store_id = ?').get(batchId, ctx.actor.storeId) as unknown as BatchRow | undefined
  if (!batch) throw notFound('Catalogue import batch')
  const reviews = (db.prepare('SELECT * FROM catalogue_review_items WHERE batch_id = ? ORDER BY row_no ASC').all(batchId) as unknown as ReviewRow[]).map(mapReview)
  return { batch: mapBatch(db, batch), reviews }
}

export function listCatalogueBatches(ctx: ServiceContext, input: { limit?: number } = {}): Record<string, unknown> {
  assertPermission(ctx, 'catalog.read')
  const limit = Math.min(Math.max(Math.trunc(Number(input.limit ?? 20)) || 20, 1), 100)
  const rows = ctx.db.prepare('SELECT * FROM catalogue_import_batches WHERE store_id = ? ORDER BY received_at DESC, rowid DESC LIMIT ?').all(ctx.actor.storeId, limit) as unknown as BatchRow[]
  return { items: rows.map((row) => mapBatch(ctx.db, row)), total: Number((ctx.db.prepare('SELECT COUNT(*) AS c FROM catalogue_import_batches WHERE store_id = ?').get(ctx.actor.storeId) as { c: number }).c) }
}

// ─────────────────────────────── import pipeline ────────────────────────────

interface ProcessRowContext {
  ctx: ServiceContext
  batch: BatchRow
  batchSource: NormalizedSource
  now: Date
  existingSkus: Set<string>
  reviewIds: string[]
}

interface ProcessedRows {
  appliedRows: Array<Record<string, unknown>>
  unchangedRows: Array<Record<string, unknown>>
  rejectedRows: CatalogueRowRejection[]
  heldCount: number
}

function classifyRowDiff(db: Db, storeId: string, productRow: Record<string, any>, proposalProduct: Record<string, unknown>): Array<{ field: string; label: string; current: unknown; proposed: unknown }> {
  const current = buildCatalogueSnapshotFromRow(productRow)
  // Snapshot-based current values for the critical extras (composition / units / aliases / allowSharedBarcode).
  const currentSnapshot = buildCatalogueSnapshot(db, storeId, productRow.id)
  const diffs: Array<{ field: string; label: string; current: unknown; proposed: unknown }> = []
  for (const field of PRODUCT_FIELD_KEYS) {
    if (proposalProduct[field] === undefined) continue
    const before = current[field] ?? null
    const after = proposalProduct[field] ?? null
    if (JSON.stringify(before) !== JSON.stringify(after)) diffs.push({ field, label: CATALOGUE_FIELD_LABELS[field] ?? field, current: before, proposed: after })
  }
  // MD-05: composition is a clinical identity fact — a composition-only difference must be a conflict,
  // never "unchanged". Comparison is semantic (normalized ingredient/strength pairs), not raw JSON/order.
  if (proposalProduct.composition !== undefined && compositionChanged(currentSnapshot.product.composition, proposalProduct.composition)) {
    diffs.push({ field: 'composition', label: CATALOGUE_FIELD_LABELS.composition, current: currentSnapshot.product.composition, proposed: proposalProduct.composition })
  }
  // Units (pack hierarchy / factors) and aliases (names/barcodes/supplier codes) are identity-relevant too.
  if (proposalProduct.units !== undefined && stableStringify(normalizeUnitsValue(currentSnapshot.units)) !== stableStringify(normalizeUnitsValue(proposalProduct.units))) {
    diffs.push({ field: 'units', label: CATALOGUE_FIELD_LABELS.units, current: currentSnapshot.units, proposed: proposalProduct.units })
  }
  if (proposalProduct.aliases !== undefined && stableStringify(normalizeAliasesValue(currentSnapshot.aliases)) !== stableStringify(normalizeAliasesValue(proposalProduct.aliases))) {
    diffs.push({ field: 'aliases', label: CATALOGUE_FIELD_LABELS.aliases, current: currentSnapshot.aliases, proposed: proposalProduct.aliases })
  }
  if (proposalProduct.allowSharedBarcode !== undefined && Boolean(proposalProduct.allowSharedBarcode) !== Boolean(currentSnapshot.product.allowSharedBarcode)) {
    diffs.push({ field: 'allowSharedBarcode', label: CATALOGUE_FIELD_LABELS.allowSharedBarcode, current: Boolean(currentSnapshot.product.allowSharedBarcode), proposed: Boolean(proposalProduct.allowSharedBarcode) })
  }
  return diffs
}

/** Extract current camelCase product field values from a raw products row. */
function buildCatalogueSnapshotFromRow(row: Record<string, any>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const { field, column } of CATALOGUE_PRODUCT_FIELDS) {
    const value = row[column]
    if (field === 'splittable') out[field] = Boolean(value)
    else if (field === 'packSizeBase' || field === 'boxesPerCase') out[field] = value === null || value === undefined ? null : Number(value)
    else out[field] = value ?? null
  }
  return out
}

function diffRuleProposal(currentRule: Record<string, any> | null, rule: Record<string, unknown>): Array<{ field: string; label: string; current: unknown; proposed: unknown }> {
  const diffs: Array<{ field: string; label: string; current: unknown; proposed: unknown }> = []
  for (const field of CLASSIFICATION_FIELD_KEYS) {
    if (rule[field] === undefined) continue
    let before: unknown
    if (!currentRule) before = null
    else if (field === 'gstRateBp') before = Number(currentRule.gst_rate_bp)
    else if (field === 'taxInclusive') before = Boolean(currentRule.tax_inclusive)
    else if (field === 'prescriptionRequired') before = Boolean(currentRule.prescription_required)
    else if (field === 'classificationVerified') before = Boolean(currentRule.classification_verified)
    else before = currentRule[CLASSIFICATION_FIELD_KEYS.includes(field) ? (field === 'storageClass' ? 'storage_class' : field) : field] ?? null
    let after: unknown = rule[field]
    if (field === 'gstRateBp') after = Number(after)
    if (field === 'taxInclusive' || field === 'prescriptionRequired' || field === 'classificationVerified') after = Boolean(after)
    if (JSON.stringify(before ?? null) !== JSON.stringify(after ?? null)) diffs.push({ field, label: CATALOGUE_FIELD_LABELS[field] ?? field, current: before ?? null, proposed: after ?? null })
  }
  return diffs
}

function insertReview(
  db: Db,
  input: {
    batch: BatchRow
    row: NormalizedRow
    source: NormalizedSource
    reviewKind: ReviewRow['review_kind']
    proposal: Record<string, unknown>
    conflicts: unknown[]
    now: Date
  },
): string {
  const id = newId()
  const nowIso = input.now.toISOString()
  db.prepare(
    `INSERT INTO catalogue_review_items (id, store_id, batch_id, row_no, sku_code, review_kind, proposed_json, conflicts_json, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
  ).run(id, input.batch.store_id, input.batch.id, input.row.rowNo, input.row.skuCode, input.reviewKind, toJson(input.proposal), toJson(input.conflicts), nowIso, nowIso)
  writeAudit(db, {
    storeId: input.batch.store_id,
    actorUserId: input.batch.received_by,
    action: 'catalogue.review.queued',
    entityType: 'catalogue_review',
    entityId: id,
    after: { reviewKind: input.reviewKind, skuCode: input.row.skuCode, batchId: input.batch.id, conflicts: input.conflicts.map((c) => (isObject(c) ? c.field : c)) },
    metadata: { rowNo: input.row.rowNo, sourceKind: input.batch.source_kind, sourceLabel: input.source.label, sourceVersion: input.source.version },
    now: input.now,
  })
  return id
}

/**
 * Process one validated source row. A row is one of:
 *  - applied: reliable+verified new variant, or a reliable verified classification update;
 *  - held: new/disputed/unverified variant or changed restriction queued for reviewer;
 *  - unchanged: no critical difference;
 *  - rejected: malformed/conflicting record recorded on the batch (never silently applied).
 * Each apply runs in its own SAVEPOINT so a failed row cannot poison the batch transaction.
 */
function processRow(input: ProcessRowContext, row: NormalizedRow): { kind: 'applied'; applied: Record<string, unknown> } | { kind: 'unchanged'; unchanged: Record<string, unknown> } | { kind: 'held' } | { kind: 'rejected'; rejection: CatalogueRowRejection } {
  const { ctx, batch, now } = input
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const source = rowSourceFor(row, input.batchSource, now)
  const skuCode = row.skuCode
  const existing = db.prepare('SELECT * FROM products WHERE store_id = ? AND sku_code = ?').get(storeId, skuCode) as Record<string, any> | undefined
  const productProposal = productProposalFrom(row)
  const productKeys = Object.keys(productProposal)
  const rule = row.rule
  const rowVerified = source.verified === true
  const ruleVerified = ruleClaimVerified(rule)

  if (!existing) {
    // New variant: require a complete product + initial rule; otherwise malformed source record.
    const missing: string[] = []
    for (const field of ['name', 'packSizeBase', 'packLabel', 'baseUnitLabel'] as const) {
      if (productProposal[field] === undefined || productProposal[field] === null || productProposal[field] === '') missing.push(`product.${field}`)
    }
    if (!rule) missing.push('rule')
    if (missing.length > 0) {
      return { kind: 'rejected', rejection: { rowNo: row.rowNo, skuCode, code: 'MALFORMED_SOURCE_RECORD', message: 'A new catalogue variant needs complete identity/pack fields and an initial classification rule', errors: missing.map((field) => `missing required ${field}`) } }
    }
    const reliable = rowVerified && ruleVerified
    const proposal = {
      rowNo: row.rowNo,
      skuCode,
      product: productProposal,
      rule,
      fieldSources: row.fieldSources,
      source: { ...source, kind: batch.source_kind },
      note: row.note,
      heldReasons: reliable ? [] : [...(rowVerified ? [] : ['Source batch/row is not marked verified']), ...(ruleVerified ? [] : ['Classification is not verified with a named source'])],
    }
    if (!reliable) {
      insertReview(db, { batch, row, source, reviewKind: 'new_variant', proposal, conflicts: [...(rowVerified ? [] : [{ field: 'source', label: 'Source verification', current: null, proposed: source.label, reason: 'Row source is not verified' }]), ...(ruleVerified ? [] : [{ field: 'classificationVerified', label: 'Classification verified', current: null, proposed: rule?.classificationVerified ?? false, reason: 'Classification has no verified source' }])], now })
      return { kind: 'held' }
    }
    db.exec('SAVEPOINT catalogue_row')
    try {
      const origin = rowOrigin(row, batch, source, ctx.actor.userId, now, 'created')
      const inputProduct = {
        skuCode,
        ...(productProposal as Record<string, any>),
        provenance: { source: source.label, sourceRef: source.ref, version: source.version, legacyVerifiedAt: source.verifiedAt, importedAt: now.toISOString() },
        rule: ruleForInput(rule!),
      } as unknown as ProductInput
      const detail = createProduct(ctx, inputProduct, origin)
      db.exec('RELEASE catalogue_row')
      return { kind: 'applied', applied: { rowNo: row.rowNo, skuCode, action: 'created', productId: detail.product.id, version: detail.product.version, sourceVersion: source.version } }
    } catch (error) {
      db.exec('ROLLBACK TO catalogue_row')
      db.exec('RELEASE catalogue_row')
      return { kind: 'rejected', rejection: { rowNo: row.rowNo, skuCode, code: error instanceof AppError ? error.code : 'CATALOGUE_ROW_FAILED', message: error instanceof Error ? error.message : String(error), errors: [error instanceof Error ? error.message : String(error)] } }
    }
  }

  // ── existing product ──────────────────────────────────────────────────────
  const productConflicts = classifyRowDiff(db, storeId, existing, productProposal)
  const effectiveFrom = rule ? String(rule.effectiveFrom ?? businessDate(ctx)) : null
  const currentForRule = rule && effectiveFrom ? currentRuleForDate(db, storeId, existing.id, effectiveFrom) : null
  const ruleDiffs = rule ? diffRuleProposal(currentForRule, rule) : []
  const ruleChanged = Boolean(rule) && (ruleDiffs.length > 0 || !currentForRule)
  if (productConflicts.length > 0) {
    const conflicts = [
      ...productConflicts.map((c) => ({ ...c, reason: c.field === 'composition' || c.field === 'units' || c.field === 'aliases' || c.field === 'allowSharedBarcode' ? 'Imported identity/clinical value differs from the stored record' : 'Imported identity/pack value differs from the stored record' })),
      ...(ruleChanged ? ruleDiffs.map((c) => ({ ...c, reason: 'Classification contribution of this disputed row' })) : []),
      ...(ruleChanged && !(rowVerified && ruleVerified) ? [{ field: 'classificationVerified', label: 'Classification verified', current: currentForRule ? Boolean(currentForRule.classification_verified) : null, proposed: rule?.classificationVerified ?? false, reason: 'Unverified classification cannot be applied' }] : []),
    ]
    insertReview(db, {
      batch, row, source, reviewKind: 'conflict',
      proposal: { rowNo: row.rowNo, skuCode, existingProductId: existing.id, existingVersion: Number(existing.version), product: productProposal, rule, fieldSources: row.fieldSources, source: { ...source, kind: batch.source_kind }, note: row.note, ruleChanged },
      conflicts, now,
    })
    return { kind: 'held' }
  }

  if (!ruleChanged) {
    // No critical product/classification difference: the import row is a verified no-op.
    return { kind: 'unchanged', unchanged: { rowNo: row.rowNo, skuCode, productId: existing.id, currentVersion: Number(existing.version) } }
  }

  // A classification-only change for an existing product.
  if (!(rowVerified && ruleVerified)) {
    const restrictionChange = ruleDiffs.some((c) => ['schedule', 'prescriptionRequired'].includes(c.field))
    const conflicts = [
      ...ruleDiffs.map((c) => ({ ...c, reason: 'Imported classification differs from the current effective rule' })),
      ...(rowVerified ? [] : [{ field: 'source', label: 'Source verification', current: null, proposed: source.label, reason: 'Row source is not verified' }]),
      ...(ruleVerified ? [] : [{ field: 'classificationVerified', label: 'Classification verified', current: currentForRule ? Boolean(currentForRule.classification_verified) : null, proposed: rule?.classificationVerified ?? false, reason: 'Classification has no verified source' }]),
    ]
    insertReview(db, {
      batch, row, source,
      reviewKind: restrictionChange ? 'changed_restriction' : 'unverified',
      proposal: { rowNo: row.rowNo, skuCode, existingProductId: existing.id, existingVersion: Number(existing.version), rule, fieldSources: row.fieldSources, source: { ...source, kind: batch.source_kind }, note: row.note, ruleChanged: true, ruleDiffs },
      conflicts, now,
    })
    return { kind: 'held' }
  }

  db.exec('SAVEPOINT catalogue_row')
  try {
    const origin = rowOrigin(row, batch, source, ctx.actor.userId, now)
    const applied = applyCatalogueRuleUpdate(ctx, existing.id, ruleForInput(rule!), origin)
    db.exec('RELEASE catalogue_row')
    const label = applied.changeType === 'classification_corrected' ? 'classification_corrected' : 'classification_added'
    return { kind: 'applied', applied: { rowNo: row.rowNo, skuCode, action: label, productId: existing.id, version: applied.version, ruleChanges: ruleDiffs.map((c) => c.field) } }
  } catch (error) {
    db.exec('ROLLBACK TO catalogue_row')
    db.exec('RELEASE catalogue_row')
    return { kind: 'rejected', rejection: { rowNo: row.rowNo, skuCode, code: error instanceof AppError ? error.code : 'CATALOGUE_ROW_FAILED', message: error instanceof Error ? error.message : String(error), errors: [error instanceof Error ? error.message : String(error)] } }
  }
}

function receiveBatch(
  ctx: ServiceContext,
  input: {
    sourceKind: BatchRow['source_kind']
    sourceLabel: string
    sourceRef: string | null
    sourceVersion: string
    sourceVerified?: boolean
    sourceVerifiedAt?: string | null
    packageId?: string | null
    packageVersion?: string | null
    packageSha256?: string | null
    contentHash: string
    rows: unknown[]
    now: Date
  },
): { batch: BatchRow; rejected: CatalogueRowRejection[] } {
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const now = input.now
  const nowIso = now.toISOString()
  const batchId = newId()
  const batchNo = nextBatchNo(db, storeId)
  const batchSource: NormalizedSource = { label: input.sourceLabel, ref: input.sourceRef, version: input.sourceVersion, verified: input.sourceVerified === true, verifiedAt: input.sourceVerifiedAt ?? null }

  db.prepare(
    `INSERT INTO catalogue_import_batches (id, store_id, batch_no, source_kind, source_label, source_ref, source_version, package_id, package_version, package_sha256, content_hash, received_by, received_at, status, rows_total, rows_applied, rows_rejected, rows_held, rejected_rows_json, summary_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'awaiting_review', ?, 0, 0, 0, '[]', '{}')`,
  ).run(batchId, storeId, batchNo, input.sourceKind, input.sourceLabel, input.sourceRef, input.sourceVersion, input.packageId ?? null, input.packageVersion ?? null, input.packageSha256 ?? null, input.contentHash, ctx.actor.userId, nowIso, input.rows.length)

  let batch = db.prepare('SELECT * FROM catalogue_import_batches WHERE id = ?').get(batchId) as unknown as BatchRow
  const processed: ProcessedRows = { appliedRows: [], unchangedRows: [], rejectedRows: [], heldCount: 0 }
  const rowCtx: ProcessRowContext = { ctx, batch, batchSource, now, existingSkus: new Set(), reviewIds: [] }

  input.rows.forEach((raw, index) => {
    const rowNo = index + 1
    const validated = validateRawRow(raw, rowNo, batchSource, now)
    if (!validated.ok) {
      processed.rejectedRows.push(validated.rejection)
      return
    }
    if (rowCtx.existingSkus.has(validated.row.skuCode)) {
      processed.rejectedRows.push({ rowNo, skuCode: validated.row.skuCode, code: 'DUPLICATE_SKU_IN_BATCH', message: 'The same SKU appears in more than one row of this batch', errors: [`duplicate skuCode ${validated.row.skuCode}`] })
      return
    }
    rowCtx.existingSkus.add(validated.row.skuCode)
    const result = processRow(rowCtx, validated.row)
    if (result.kind === 'applied') processed.appliedRows.push(result.applied)
    else if (result.kind === 'unchanged') processed.unchangedRows.push(result.unchanged)
    else if (result.kind === 'held') processed.heldCount += 1
    else processed.rejectedRows.push(result.rejection)
  })

  const summary = { appliedRows: processed.appliedRows, unchangedRows: processed.unchangedRows, heldCount: processed.heldCount, source: { label: input.sourceLabel, ref: input.sourceRef, version: input.sourceVersion, kind: input.sourceKind, verifiedAt: input.sourceVerifiedAt ?? null } }
  db.prepare('UPDATE catalogue_import_batches SET rejected_rows_json = ?, summary_json = ? WHERE id = ?').run(toJson(processed.rejectedRows), toJson(summary), batchId)
  batch = refreshBatch(db, batchId, now)
  writeAudit(db, {
    storeId,
    actorUserId: ctx.actor.userId,
    action: 'catalogue.import.received',
    entityType: 'catalogue_import_batch',
    entityId: batchId,
    after: { batchNo, sourceKind: input.sourceKind, sourceLabel: input.sourceLabel, sourceVersion: input.sourceVersion, status: batch.status, rowsTotal: input.rows.length, applied: batch.rows_applied, held: batch.rows_held, rejected: batch.rows_rejected },
    metadata: { packageId: input.packageId ?? null, packageSha256: input.packageSha256 ?? null, rejectedRows: processed.rejectedRows.map((r) => ({ rowNo: r.rowNo, skuCode: r.skuCode, code: r.code })) },
    now,
  })
  return { batch, rejected: processed.rejectedRows }
}

// ─────────────────────────────── manual feed ────────────────────────────────

export interface ImportCatalogueFeedInput {
  source?: CatalogueSourceInput
  rows?: unknown[]
  /** Optional operator note recorded on the batch. */
  note?: string | null
}

function assertNewSourceVersion(db: Db, storeId: string, sourceKind: BatchRow['source_kind'], label: string, ref: string | null, version: string, contentHash: string, pkg?: { packageId: string; packageSha256: string }): void {
  const sourceLabel = label
  if (sourceKind === 'signed_package' && pkg) {
    const sameSha = db.prepare('SELECT id, batch_no FROM catalogue_import_batches WHERE store_id = ? AND package_sha256 = ?').get(storeId, pkg.packageSha256) as { id: string; batch_no: string } | undefined
    if (sameSha) throw conflict('DUPLICATE_CATALOGUE_PACKAGE', `This exact signed catalogue package was already received as batch ${sameSha.batch_no}`, { batchId: sameSha.id, batchNo: sameSha.batch_no })
  }
  const existing = db
    .prepare(
      `SELECT id, batch_no, source_version, content_hash, package_version FROM catalogue_import_batches
       WHERE store_id = ? AND source_kind = ? AND source_label = ? AND COALESCE(source_ref, '') = ? ORDER BY received_at DESC, rowid DESC`,
    )
    .all(storeId, sourceKind, sourceLabel, ref ?? '') as Array<{ id: string; batch_no: string; source_version: string; content_hash: string; package_version: string | null }>
  const exact = existing.find((b) => (b.package_version ?? b.source_version) === version && b.content_hash === contentHash)
  if (exact) throw conflict('DUPLICATE_CATALOGUE_FEED', `This catalogue source version and content were already received as batch ${exact.batch_no}`, { batchId: exact.id, batchNo: exact.batch_no })
  const sameVersion = existing.find((b) => (b.package_version ?? b.source_version) === version)
  if (sameVersion) throw conflict('CATALOGUE_VERSION_CONFLICT', `Catalogue source version ${version} was already received with different content; publish a new version`, { batchId: sameVersion.id, batchNo: sameVersion.batch_no, version })
  const newer = existing.find((b) => compareUpdateVersions(b.package_version ?? b.source_version, version) > 0)
  if (newer) throw conflict('CATALOGUE_VERSION_NOT_NEWER', `Catalogue source version ${version} is older than the already-received version ${newer.package_version ?? newer.source_version}`, { batchId: newer.id, batchNo: newer.batch_no, version, latestVersion: newer.package_version ?? newer.source_version })
}

export function importCatalogueFeed(ctx: ServiceContext, input: ImportCatalogueFeedInput): Record<string, unknown> {
  assertPermission(ctx, 'catalog.manage')
  const rawSource = isObject(input.source) ? (input.source as CatalogueSourceInput) : {}
  const version = reqString(rawSource.version)
  if (!version || !VERSION_RE.test(version)) {
    throw badRequest('INVALID_CATALOGUE_VERSION', 'Catalogue source version must look like MAJOR.MINOR.PATCH (e.g. 2026.12.1)', { version: rawSource.version ?? null })
  }
  const label = reqString(rawSource.label)
  if (!label || label.length > 160) throw badRequest('VALIDATION_ERROR', 'source.label is required (max 160 characters)')
  const ref = reqString(rawSource.ref)
  if (ref && ref.length > 160) throw badRequest('VALIDATION_ERROR', 'source.ref must be at most 160 characters')
  const rows = Array.isArray(input.rows) ? input.rows : null
  if (!rows || rows.length === 0) throw badRequest('CATALOGUE_ROWS_REQUIRED', 'A catalogue import needs at least one row', {})
  if (rows.length > 500) throw badRequest('CATALOGUE_ROWS_TOO_MANY', 'A catalogue import is limited to 500 rows; split it into versioned batches', { rows: rows.length })
  const source: NormalizedSource = normalizeFeedSource({ ...rawSource, version, label, ref }, version)
  const now = ctx.now()
  // MD-05 chronology: a source-declared verification time cannot be in the future (skew is clamped to now).
  source.verifiedAt = checkVerificationTime(source.verifiedAt, now, 'source.verifiedAt')
  const contentHash = catalogueContentHash({ source: { label, ref, version }, rows })

  return withImmediate(ctx.db, () => {
    const storeId = ctx.actor.storeId
    assertNewSourceVersion(ctx.db, storeId, 'manual_feed', label, ref, version, contentHash)
    const { batch } = receiveBatch(ctx, {
      sourceKind: 'manual_feed',
      sourceLabel: label,
      sourceRef: ref,
      sourceVersion: version,
      sourceVerified: source.verified === true,
      sourceVerifiedAt: source.verifiedAt,
      contentHash,
      rows,
      now,
    })
    void source
    return getCatalogueBatch(ctx, batch.id)
  })
}

// ───────────────────────────── signed package import ─────────────────────────

function mapPackageError(error: unknown): never {
  if (error instanceof UpdatePackageError) {
    const status = error.code === 'PACKAGE_INVALID' || error.code === 'PACKAGE_CORRUPT' || error.code === 'PACKAGE_NOT_RECOGNIZED' || error.code === 'PACKAGE_TOO_LARGE' || error.code === 'PACKAGE_EXPIRED' || error.code === 'PACKAGE_NOT_YET_VALID' ? 422 : 409
    throw new AppError(status, error.code, error.message, { hint: error.hint, details: error.details })
  }
  throw error
}

export interface ImportSignedCataloguePackageInput {
  packagePath?: string
}

export function importSignedCataloguePackage(
  ctx: ServiceContext,
  input: ImportSignedCataloguePackageInput,
  options: { trustAnchors?: readonly import('./update-trust').UpdateTrustAnchor[]; now?: Date } = {},
): Record<string, unknown> {
  assertPermission(ctx, 'catalog.manage')
  const packagePath = reqString(input.packagePath)
  if (!packagePath) throw badRequest('VALIDATION_ERROR', 'packagePath is required (a local/USB path to the signed .phup catalogue package)', {})
  let raw: Buffer
  try {
    raw = readFileSync(packagePath)
  } catch {
    throw badRequest('PACKAGE_NOT_READABLE', 'The signed catalogue package could not be read from that local path', { packagePath })
  }
  const now = options.now ?? ctx.now()
  let parsed: ParsedUpdatePackage
  try {
    parsed = parseUpdatePackage(raw, { trustAnchors: options.trustAnchors, now })
  } catch (error) {
    mapPackageError(error)
  }
  const payload = parsed!.payload
  if (payload.kind !== 'catalogue') {
    throw badRequest('CATALOGUE_PACKAGE_KIND_INVALID', 'This endpoint accepts a signed catalogue package (kind="catalogue"); use Settings → Offline updates for software/combined packages', { kind: payload.kind })
  }
  if ((payload.migrations?.length ?? 0) > 0 || (payload.configuration?.settings?.length ?? 0) > 0) {
    throw badRequest('CATALOGUE_PACKAGE_NOT_CATALOGUE_ONLY', 'A signed catalogue package must not carry migrations or configuration settings; use Settings → Offline updates for those', { migrations: payload.migrations?.length ?? 0, settings: payload.configuration?.settings?.length ?? 0 })
  }
  try {
    validateUpdateCompatibility(payload, { currentSchemaVersion: MIGRATIONS.length })
  } catch (error) {
    mapPackageError(error)
  }
  const products = payload.catalogue?.products ?? []
  const rules = payload.catalogue?.rules ?? []
  if (products.length === 0 && rules.length === 0) throw badRequest('CATALOGUE_PACKAGE_EMPTY', 'The signed catalogue package contains no products or classification rules', {})
  const skus = new Set<string>()
  for (const product of products) {
    const sku = String(product.skuCode).trim().toUpperCase()
    if (skus.has(sku)) throw badRequest('DUPLICATE_CATALOGUE_SKU', `The package defines SKU ${sku} more than once`, { skuCode: sku })
    skus.add(sku)
  }
  for (const item of rules) {
    const sku = String(item.skuCode).trim().toUpperCase()
    if (skus.has(sku)) throw badRequest('DUPLICATE_CATALOGUE_SKU', `The package defines both a product and a separate rule for SKU ${sku}; include the rule inside the product or target an existing SKU only`, { skuCode: sku })
    skus.add(sku)
  }

  // Map signed package rows onto the same verified source-row pipeline as a manual feed.
  const packageProvenance = (provenance: Record<string, unknown> | undefined): { verified: boolean; source?: string; ref?: string; version?: string; verifiedAt?: string; fieldSources?: Record<string, any> } => {
    const p = provenance ?? {}
    const fs = isObject(p.fieldSources) ? (p.fieldSources as Record<string, any>) : {}
    return {
      // The package signature authenticates the vendor's data; only an explicit provenance.verified=false
      // marks a row as unverified (and holds it for review). Classification still needs its own verified source.
      verified: p.verified !== false,
      source: typeof p.source === 'string' ? p.source : (typeof payload.vendor === 'string' ? payload.vendor : undefined),
      ref: typeof p.sourceRef === 'string' ? p.sourceRef : parsed!.payload.packageId,
      version: typeof p.version === 'string' ? p.version : parsed!.payload.version,
      verifiedAt: typeof p.verifiedAt === 'string' ? p.verifiedAt : undefined,
      fieldSources: fs,
    }
  }
  const rows: unknown[] = []
  for (const product of products) {
    const { rule, provenance, skuCode: _skuCode, ...productFields } = product as unknown as Record<string, any>
    const prov = packageProvenance(provenance)
    rows.push({
      skuCode: product.skuCode,
      product: productFields,
      rule,
      fieldSources: prov.fieldSources,
      source: { label: prov.source ?? payload.vendor, ref: prov.ref ?? payload.packageId, version: prov.version ?? payload.version, verified: prov.verified, ...(prov.verifiedAt ? { verifiedAt: prov.verifiedAt } : {}) },
    })
  }
  for (const item of rules) {
    const prov = packageProvenance(undefined)
    rows.push({
      skuCode: item.skuCode,
      rule: item.rule,
      source: { label: payload.vendor, ref: payload.packageId, version: payload.version, verified: prov.verified },
    })
  }
  const contentHash = parsed!.packageSha256
  return withImmediate(ctx.db, () => {
    const storeId = ctx.actor.storeId
    assertNewSourceVersion(ctx.db, storeId, 'signed_package', payload.vendor, payload.packageId, payload.version, contentHash, { packageId: payload.packageId, packageSha256: parsed!.packageSha256 })
    const { batch } = receiveBatch(ctx, {
      sourceKind: 'signed_package',
      sourceLabel: payload.vendor,
      sourceRef: payload.packageId,
      sourceVersion: payload.version,
      sourceVerified: true, // trusted Ed25519 signature
      packageId: payload.packageId,
      packageVersion: payload.version,
      packageSha256: parsed!.packageSha256,
      contentHash,
      rows,
      now: ctx.now(),
    })
    return getCatalogueBatch(ctx, batch.id)
  })
}

// ─────────────────────────────── reviewer workflow ──────────────────────────

export function listCatalogueReviews(ctx: ServiceContext, input: { status?: string; batchId?: string; limit?: number } = {}): Record<string, unknown> {
  assertPermission(ctx, 'catalog.classification.manage')
  const db = ctx.db
  const where = ['store_id = ?']
  const params: unknown[] = [ctx.actor.storeId]
  if (input.status && input.status !== 'all') {
    if (!['pending', 'approved', 'rejected'].includes(input.status)) throw badRequest('VALIDATION_ERROR', 'status must be pending, approved, rejected or all')
    where.push('status = ?')
    params.push(input.status)
  }
  if (input.batchId) {
    where.push('batch_id = ?')
    params.push(input.batchId)
  }
  const limit = Math.min(Math.max(Math.trunc(Number(input.limit ?? 100)) || 100, 1), 200)
  const rows = db.prepare(`SELECT * FROM catalogue_review_items WHERE ${where.join(' AND ')} ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END, created_at ASC, row_no ASC LIMIT ?`).all(...(params as never[]), limit) as unknown as ReviewRow[]
  const counts = reviewCounts(db, '') // placeholder for readability; real counts queried below
  void counts
  const pending = Number((db.prepare("SELECT COUNT(*) AS c FROM catalogue_review_items WHERE store_id = ? AND status = 'pending'").get(ctx.actor.storeId) as { c: number }).c)
  return { items: rows.map(mapReview), total: rows.length, pendingCount: pending }
}

function requireReviewer(ctx: ServiceContext): void {
  assertPermission(ctx, 'catalog.classification.manage')
}

/** Apply the approved proposal. Reviewer authority covers creating/updating the catalogue record from the approved proposal. */
function reviewerAuthorityContext(ctx: ServiceContext): ServiceContext {
  const permissions = new Set(ctx.actor.permissions)
  permissions.add('catalog.manage' as never)
  return { ...ctx, actor: { ...ctx.actor, permissions } as Actor }
}

export interface ApproveReviewInput {
  note?: string | null
  /** Reviewer's explicit verification of an unverified classification (both source and flag are required together). */
  classificationVerified?: boolean
  source?: string | null
  verifiedAt?: string | null
}

export function approveCatalogueReview(ctx: ServiceContext, reviewId: string, input: ApproveReviewInput = {}): Record<string, unknown> {
  requireReviewer(ctx)
  return withImmediate(ctx.db, () => {
    const db = ctx.db
    const storeId = ctx.actor.storeId
    const now = ctx.now()
    const nowIso = now.toISOString()
    const review = db.prepare('SELECT * FROM catalogue_review_items WHERE id = ? AND store_id = ?').get(reviewId, storeId) as unknown as ReviewRow | undefined
    if (!review) throw notFound('Catalogue review item')
    if (review.status !== 'pending') throw conflict('REVIEW_ALREADY_DECIDED', `This catalogue review was already ${review.status}`, { reviewId, status: review.status })
    const batch = db.prepare('SELECT * FROM catalogue_import_batches WHERE id = ? AND store_id = ?').get(review.batch_id, storeId) as unknown as BatchRow
    const proposal = fromJson<Record<string, any>>(review.proposed_json, {})
    const note = reqString(input.note)
    const verifySource = reqString(input.source)
    let overrideVerified = false
    if (input.classificationVerified === true) {
      if (!verifySource) throw badRequest('CLASSIFICATION_SOURCE_REQUIRED', 'To verify a classification, the reviewer must record the source of the verification', { reviewId })
      overrideVerified = true
    } else if (input.classificationVerified === false) {
      throw badRequest('VALIDATION_ERROR', 'classificationVerified=false cannot be used to approve a classification change; reject the item instead', { reviewId })
    }
    // MD-05 chronology: verifiedAt may not be in the future (small clock skew is clamped to now), so
    // the recorded verification time can never be later than this review's decided_at.
    const checkedVerifiedAt = checkVerificationTime(input.verifiedAt, now)
    const verificationOverride = overrideVerified ? { source: verifySource!, verifiedAt: checkedVerifiedAt ?? nowIso } : undefined
    const source = { ...(proposal.source ?? {}) } as NormalizedSource
    const bd = businessDate(ctx)
    const proposedRule = isObject(proposal.rule) ? proposal.rule : null
    // MD-05 backdated correction: an effective date before today changes the effective-dated classification
    // as of that date for later lookups/quotes/sales and as-of reports that re-derive classification. It is
    // allowed, but requires an explicit reviewer note/reason so the audit trail explains the change. No
    // historical sale-line snapshot, posted document or audit row is mutated and there is no closed-period guard.
    if (review.review_kind !== 'new_variant' && proposedRule && proposal.ruleChanged !== false) {
      const proposedEffectiveFrom = typeof proposedRule.effectiveFrom === 'string' && proposedRule.effectiveFrom ? proposedRule.effectiveFrom : bd
      if (proposedEffectiveFrom < bd && !note) {
        throw badRequest('CORRECTION_REASON_REQUIRED', 'A backdated classification correction requires a non-empty reviewer note', { reviewId, effectiveFrom: proposedEffectiveFrom, businessDate: bd })
      }
    }
    const origin: CatalogueChangeOrigin = {
      sourceKind: batch.source_kind === 'signed_package' ? 'signed_package' : 'correction',
      sourceLabel: source.label ?? batch.source_label,
      sourceRef: source.ref ?? batch.source_ref,
      sourceVersion: source.version ?? batch.source_version,
      batchId: batch.id,
      actorUserId: ctx.actor.userId,
      reason: note ?? `Approved catalogue review (${review.review_kind})`,
      sourceVerified: true,
      sourceVerifiedAt: verificationOverride?.verifiedAt ?? clampSourceVerifiedAt(source.verifiedAt, now),
      extraValues: isObject(proposal.product) && proposal.product.allowSharedBarcode !== undefined ? { allowSharedBarcode: Boolean(proposal.product.allowSharedBarcode) } : undefined,
      fieldSources: isObject(proposal.fieldSources) ? proposal.fieldSources : {},
      changeType: review.review_kind === 'new_variant' ? 'created' : undefined,
    }
    const authority = reviewerAuthorityContext(ctx)
    let appliedProductId: string | null = proposal.existingProductId ?? null
    let ruleApplied = false
    let productCreated = false
    let heldClassification = false

    try {
      if (review.review_kind === 'new_variant') {
        const product = isObject(proposal.product) ? proposal.product : {}
        const rule = isObject(proposal.rule) ? proposal.rule : null
        if (!rule) throw badRequest('REVIEW_PROPOSAL_INVALID', 'This new-variant review has no classification rule to apply', { reviewId })
        const effectiveRule = verificationOverride
          ? ruleForInput(rule, verificationOverride)
          : ruleClaimVerified(rule)
            ? ruleForInput(rule)
            : (() => { heldClassification = true; return heldUnverifiedRule(rule) })()
        const created = createProduct(authority, { skuCode: review.sku_code, ...(product as Record<string, any>), provenance: { source: source.label, sourceRef: source.ref, version: source.version, importedAt: nowIso, reviewId }, rule: effectiveRule } as unknown as ProductInput, origin)
        appliedProductId = created.product.id
        productCreated = true
        ruleApplied = true
      } else {
        const existingId = proposal.existingProductId as string | undefined
        if (!existingId) throw badRequest('REVIEW_PROPOSAL_INVALID', 'This review has no linked existing product', { reviewId })
        const product = isObject(proposal.product) ? (proposal.product as Record<string, any>) : {}
        const patch: Record<string, any> = {}
        for (const key of Object.keys(product)) if (product[key] !== undefined) patch[key] = product[key]
        let productChanged = false
        if (Object.keys(patch).length > 0) {
          const before = getProduct(db, storeId, existingId)
          const beforeFields = buildCatalogueSnapshotFromRow(before as unknown as Record<string, any>)
          const beforeSnapshot = buildCatalogueSnapshot(db, storeId, existingId)
          let anyDiff = PRODUCT_FIELD_KEYS.some((field) => patch[field] !== undefined && JSON.stringify(beforeFields[field] ?? null) !== JSON.stringify(patch[field] ?? null))
          // Critical extras: composition, units, aliases and the shared-barcode flag are conflict-checked and applied too.
          if (!anyDiff && patch.composition !== undefined) anyDiff = compositionChanged(beforeSnapshot.product.composition, patch.composition)
          if (!anyDiff && patch.units !== undefined) anyDiff = stableStringify(normalizeUnitsValue(beforeSnapshot.units)) !== stableStringify(normalizeUnitsValue(patch.units))
          if (!anyDiff && patch.aliases !== undefined) anyDiff = stableStringify(normalizeAliasesValue(beforeSnapshot.aliases)) !== stableStringify(normalizeAliasesValue(patch.aliases))
          if (!anyDiff && patch.allowSharedBarcode !== undefined) anyDiff = Boolean(patch.allowSharedBarcode) !== Boolean(beforeSnapshot.product.allowSharedBarcode)
          if (anyDiff) {
            updateProduct(authority, existingId, patch, origin)
            productChanged = true
          }
        }
        void productChanged
        const rule = isObject(proposal.rule) ? proposal.rule : null
        if (rule && proposal.ruleChanged !== false) {
          const effectiveRule = verificationOverride
            ? ruleForInput(rule, verificationOverride)
            : ruleClaimVerified(rule)
              ? ruleForInput(rule)
              : null
          if (effectiveRule) {
            applyCatalogueRuleUpdate(authority, existingId, effectiveRule, origin)
            ruleApplied = true
          } else if (review.review_kind === 'conflict') {
            // Identity conflict approved, but an unverified classification change is NOT applied:
            // the restriction stays on hold until a verified source is recorded.
            heldClassification = true
          } else {
            throw conflict('CLASSIFICATION_VERIFICATION_REQUIRED', 'A classification change cannot be approved without a verified source. Record the verified source (classificationVerified + source) or reject this item.', { reviewId, skuCode: review.sku_code })
          }
        }
        appliedProductId = existingId
      }
      db.prepare("UPDATE catalogue_review_items SET status = 'approved', decision_by = ?, decided_at = ?, decision_note = ?, applied_product_id = ?, updated_at = ? WHERE id = ? AND status = 'pending'").run(ctx.actor.userId, nowIso, note, appliedProductId, nowIso, reviewId)
    } catch (error) {
      if (error instanceof AppError) throw error
      throw error
    }
    const refreshed = db.prepare('SELECT * FROM catalogue_review_items WHERE id = ?').get(reviewId) as unknown as ReviewRow
    refreshBatch(db, batch.id, now)
    const productVersion = appliedProductId ? Number((db.prepare('SELECT version FROM products WHERE id = ?').get(appliedProductId) as { version: number } | undefined)?.version ?? 0) : null
    writeAudit(db, {
      storeId,
      actorUserId: ctx.actor.userId,
      action: 'catalogue.review.approved',
      entityType: 'catalogue_review',
      entityId: reviewId,
      before: { status: 'pending', reviewKind: review.review_kind, skuCode: review.sku_code },
      after: { status: 'approved', appliedProductId, ruleApplied, productCreated, heldClassification, productVersion, verificationSource: verificationOverride?.source ?? null, verificationVerifiedAt: verificationOverride?.verifiedAt ?? null, backdatedRule: Boolean(review.review_kind !== 'new_variant' && proposedRule && proposedRule.effectiveFrom && String(proposedRule.effectiveFrom) < bd) },
      reason: note ?? null,
      metadata: { batchId: batch.id, rowNo: review.row_no, conflictFields: fromJson<unknown[]>(review.conflicts_json, []).map((c) => (isObject(c) ? c.field : c)) },
      now,
    })
    return { review: mapReview(refreshed), appliedProductId, productVersion, productCreated, ruleApplied, heldClassification, batch: getCatalogueBatch(ctx, batch.id).batch }
  })
}

export function rejectCatalogueReview(ctx: ServiceContext, reviewId: string, input: { reason?: string | null } = {}): Record<string, unknown> {
  requireReviewer(ctx)
  const reason = reqString(input.reason)
  if (!reason) throw badRequest('REJECTION_REASON_REQUIRED', 'A rejection reason is required for the catalogue review audit trail', { reviewId })
  return withImmediate(ctx.db, () => {
    const db = ctx.db
    const now = ctx.now()
    const nowIso = now.toISOString()
    const review = db.prepare('SELECT * FROM catalogue_review_items WHERE id = ? AND store_id = ?').get(reviewId, ctx.actor.storeId) as unknown as ReviewRow | undefined
    if (!review) throw notFound('Catalogue review item')
    if (review.status !== 'pending') throw conflict('REVIEW_ALREADY_DECIDED', `This catalogue review was already ${review.status}`, { reviewId, status: review.status })
    db.prepare("UPDATE catalogue_review_items SET status = 'rejected', decision_by = ?, decided_at = ?, decision_note = ?, updated_at = ? WHERE id = ? AND status = 'pending'").run(ctx.actor.userId, nowIso, reason.slice(0, 1000), nowIso, reviewId)
    refreshBatch(db, review.batch_id, now)
    const refreshed = db.prepare('SELECT * FROM catalogue_review_items WHERE id = ?').get(reviewId) as unknown as ReviewRow
    writeAudit(db, {
      storeId: ctx.actor.storeId,
      actorUserId: ctx.actor.userId,
      action: 'catalogue.review.rejected',
      entityType: 'catalogue_review',
      entityId: reviewId,
      before: { status: 'pending', reviewKind: review.review_kind, skuCode: review.sku_code },
      after: { status: 'rejected', decisionNote: reason.slice(0, 1000) },
      reason,
      metadata: { batchId: review.batch_id, rowNo: review.row_no },
      now,
    })
    return { review: mapReview(refreshed), batch: getCatalogueBatch(ctx, review.batch_id).batch }
  })
}

// ─────────────────────── provenance / versions / rollback ────────────────────

function mapVersionSummary(row: Record<string, any>): Record<string, unknown> {
  const diff = fromJson<CatalogueDiffEntry[]>(row.diff_json, [])
  return {
    version: Number(row.version),
    changeType: row.change_type,
    sourceKind: row.source_kind,
    sourceLabel: row.source_label,
    sourceRef: row.source_ref,
    sourceVersion: row.source_version,
    batchId: row.batch_id,
    actorUserId: row.actor_user_id,
    reason: row.reason,
    restoredFromVersion: row.restored_from_version === null || row.restored_from_version === undefined ? null : Number(row.restored_from_version),
    createdAt: row.created_at,
    changedFields: diff.map((entry) => entry.path),
  }
}

export function getProductProvenance(ctx: ServiceContext, productId: string): Record<string, unknown> {
  assertPermission(ctx, 'catalog.read')
  return withImmediate(ctx.db, () => {
    const db = ctx.db
    const storeId = ctx.actor.storeId
    const now = ctx.now()
    ensureProductHistory(db, storeId, productId, now)
    const product = getProduct(db, storeId, productId)
    const rows = db.prepare('SELECT * FROM catalogue_field_provenance WHERE product_id = ?').all(productId) as Array<Record<string, any>>
    const byField = new Map(rows.map((row) => [row.field, row]))
    const fields = CRITICAL_CATALOGUE_FIELDS.map((field) => {
      const row = byField.get(field)
      return {
        field,
        label: CATALOGUE_FIELD_LABELS[field] ?? field,
        value: row ? fromJson<unknown>(row.value_json, null) : null,
        sourceKind: row?.source_kind ?? null,
        sourceLabel: row?.source_label ?? null,
        sourceRef: row?.source_ref ?? null,
        sourceVersion: row?.source_version ?? null,
        verified: Boolean(row?.verified),
        verifiedBy: row?.verified_by ?? null,
        verifiedAt: row?.verified_at ?? null,
        recordedBy: row?.recorded_by ?? null,
        recordedAt: row?.recorded_at ?? null,
        batchId: row?.batch_id ?? null,
        updatedAt: row?.updated_at ?? null,
      }
    })
    const versionRows = db.prepare('SELECT * FROM catalogue_product_versions WHERE product_id = ? AND store_id = ? ORDER BY version DESC').all(productId, storeId) as Array<Record<string, any>>
    // Last verified date = newest verified field provenance OR a verified effective-dated rule
    // (a future-dated verified rule is recorded on the rule/snapshot even before it becomes current).
    const ruleVerifiedAts = (db.prepare('SELECT verified_at FROM product_rules WHERE product_id = ? AND verified_at IS NOT NULL').all(productId) as Array<{ verified_at: string }>).map((row) => row.verified_at)
    const verifiedAts = [...fields.map((field) => field.verifiedAt), ...ruleVerifiedAts].filter((value): value is string => Boolean(value))
    const lastVerifiedAt = verifiedAts.length > 0 ? verifiedAts.sort().at(-1)! : null
    return {
      product: { id: product.id, skuCode: product.sku_code, name: product.name, version: Number(product.version), status: product.status },
      fields,
      versions: versionRows.map(mapVersionSummary),
      currentVersion: Number(product.version),
      lastVerifiedAt,
      unverifiedFieldCount: fields.filter((field) => !field.verified).length,
      pendingReviewCount: Number(
        (db.prepare("SELECT COUNT(*) AS c FROM catalogue_review_items WHERE store_id = ? AND status = 'pending' AND proposed_json LIKE ?").get(storeId, `%"existingProductId":"${productId}"%`) as { c: number }).c,
      ),
      businessDate: businessDate(ctx),
    }
  })
}

export function listProductVersions(ctx: ServiceContext, productId: string): Record<string, unknown> {
  assertPermission(ctx, 'catalog.read')
  return withImmediate(ctx.db, () => {
    ensureProductHistory(ctx.db, ctx.actor.storeId, productId, ctx.now())
    const product = getProduct(ctx.db, ctx.actor.storeId, productId)
    const rows = ctx.db.prepare('SELECT * FROM catalogue_product_versions WHERE product_id = ? AND store_id = ? ORDER BY version DESC').all(productId, ctx.actor.storeId) as Array<Record<string, any>>
    return { productId, currentVersion: Number(product.version), versions: rows.map(mapVersionSummary) }
  })
}

export function getProductVersion(ctx: ServiceContext, productId: string, version: number, compareTo?: number): Record<string, unknown> {
  assertPermission(ctx, 'catalog.read')
  return withImmediate(ctx.db, () => {
    const db = ctx.db
    const storeId = ctx.actor.storeId
    ensureProductHistory(db, storeId, productId, ctx.now())
    const row = db.prepare('SELECT * FROM catalogue_product_versions WHERE product_id = ? AND store_id = ? AND version = ?').get(productId, storeId, version) as Record<string, any> | undefined
    if (!row) throw notFound('Catalogue product version')
    const snapshot = fromJson<CatalogueSnapshot>(row.snapshot_json, {} as CatalogueSnapshot)
    let diff = fromJson<CatalogueDiffEntry[]>(row.diff_json, [])
    let against: number | null = null
    if (compareTo !== undefined && compareTo !== null) {
      if (!Number.isInteger(compareTo) || compareTo < 1) throw badRequest('VALIDATION_ERROR', 'compareTo must be a positive version number', { compareTo })
      const other = db.prepare('SELECT snapshot_json FROM catalogue_product_versions WHERE product_id = ? AND store_id = ? AND version = ?').get(productId, storeId, compareTo) as { snapshot_json: string } | undefined
      if (!other) throw notFound('Catalogue product version to compare')
      diff = diffCatalogueSnapshots(fromJson<CatalogueSnapshot>(other.snapshot_json, {} as CatalogueSnapshot), snapshot)
      against = compareTo
    }
    return { version: { ...mapVersionSummary(row), snapshot, diff, comparedTo: against } }
  })
}

export interface RollbackCatalogueVersionInput {
  reason?: string | null
}

export function rollbackProductVersion(ctx: ServiceContext, productId: string, targetVersion: number, input: RollbackCatalogueVersionInput = {}): Record<string, unknown> {
  assertPermission(ctx, 'catalog.manage')
  const reason = reqString(input.reason)
  if (!reason) throw badRequest('ROLLBACK_REASON_REQUIRED', 'A reason is required to roll back a catalogue version', { productId, targetVersion })
  if (!Number.isInteger(targetVersion) || targetVersion < 1) throw badRequest('VALIDATION_ERROR', 'targetVersion must be a positive integer', { targetVersion })
  return withImmediate(ctx.db, () => {
    const db = ctx.db
    const storeId = ctx.actor.storeId
    const now = ctx.now()
    const nowIso = now.toISOString()
    ensureProductHistory(db, storeId, productId, now)
    const product = getProduct(db, storeId, productId)
    const currentVersion = Number(product.version)
    if (targetVersion >= currentVersion) {
      throw conflict('INVALID_ROLLBACK_TARGET', 'Rollback must target a version older than the current version; corrections create a new version', { productId, currentVersion, targetVersion })
    }
    const targetRow = db.prepare('SELECT * FROM catalogue_product_versions WHERE product_id = ? AND store_id = ? AND version = ?').get(productId, storeId, targetVersion) as Record<string, any> | undefined
    if (!targetRow) throw notFound('Catalogue product version')
    const target = fromJson<CatalogueSnapshot>(targetRow.snapshot_json, {} as CatalogueSnapshot)
    const before = buildCatalogueSnapshot(db, storeId, productId)
    if (target.product.skuCode !== before.product.skuCode) {
      const skuTaken = db.prepare('SELECT id FROM products WHERE store_id = ? AND sku_code = ? AND id <> ?').get(storeId, target.product.skuCode, productId)
      if (skuTaken) throw conflict('SKU_IN_USE', `Cannot restore version ${targetVersion}: SKU ${target.product.skuCode} is now used by another product`, { skuCode: target.product.skuCode })
    }
    if (target.product.barcode && target.product.barcode !== before.product.barcode) {
      const barcodeTaken = db.prepare('SELECT id FROM products WHERE store_id = ? AND barcode = ? AND id <> ?').get(storeId, target.product.barcode, productId)
      if (barcodeTaken) throw conflict('BARCODE_IN_USE', `Cannot restore version ${targetVersion}: barcode ${target.product.barcode} is now used by another product`, { barcode: target.product.barcode })
    }
    const packIdentity = (s: CatalogueSnapshot) => stableStringify({ skuCode: s.product.skuCode, packSizeBase: s.product.packSizeBase, packLabel: s.product.packLabel, baseUnitLabel: s.product.baseUnitLabel, splittable: s.product.splittable, units: s.units })
    const refs = assertProductReferenced(db, productId)
    if (refs.referenced && packIdentity(target) !== packIdentity(before)) {
      throw conflict('ROLLBACK_PACK_LOCKED', 'Cannot roll back to a version with different SKU/pack/unit factors because stock, purchase or sale history references this product; create a new variant instead', { productId, targetVersion, referencedBy: refs.refs })
    }
    const t = target.product
    db.prepare(
      `UPDATE products SET sku_code = ?, name = ?, brand = ?, generic_name = ?, strength = ?, dosage_form = ?, route = ?, release_type = ?, manufacturer = ?,
         pack_size_base = ?, pack_label = ?, base_unit_label = ?, boxes_per_case = ?, barcode = ?, category = ?, default_rack = ?, splittable = ?,
         status = ?, composition_json = ?, provenance_json = ?, notes = ?, version = ?, updated_at = ? WHERE id = ? AND store_id = ?`,
    ).run(
      t.skuCode, t.name, t.brand, t.genericName, t.strength, t.dosageForm, t.route, t.releaseType, t.manufacturer,
      t.packSizeBase, t.packLabel, t.baseUnitLabel, t.boxesPerCase, t.barcode, t.category, t.defaultRack, t.splittable ? 1 : 0,
      t.status, toJson(t.composition), toJson(t.provenanceMeta ?? {}), t.notes, currentVersion + 1, nowIso, productId, storeId,
    )
    db.prepare('DELETE FROM product_units WHERE product_id = ?').run(productId)
    const insertUnit = db.prepare('INSERT INTO product_units(id, product_id, code, label, factor_to_base, can_sell, can_purchase, is_default_sale, is_default_purchase, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    for (const unit of target.units) insertUnit.run(newId(), productId, unit.code, unit.label, unit.factorToBase, unit.canSell ? 1 : 0, unit.canPurchase ? 1 : 0, unit.isDefaultSale ? 1 : 0, unit.isDefaultPurchase ? 1 : 0, nowIso)
    db.prepare('DELETE FROM product_aliases WHERE product_id = ?').run(productId)
    const insertAlias = db.prepare('INSERT INTO product_aliases(id, store_id, product_id, alias, kind, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    for (const alias of target.aliases) insertAlias.run(newId(), storeId, productId, alias.alias, alias.kind, nowIso)
    db.prepare('DELETE FROM product_rules WHERE product_id = ? AND store_id = ?').run(productId, storeId)
    const insertRuleRow = db.prepare(
      `INSERT INTO product_rules (id, store_id, product_id, effective_from, effective_to, hsn, gst_rate_bp, tax_inclusive, schedule, prescription_required, classification_verified, storage_class, source, verified_at, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    for (const rule of target.rules) {
      insertRuleRow.run(rule.id, storeId, productId, rule.effectiveFrom, rule.effectiveTo, rule.hsn, rule.gstRateBp, rule.taxInclusive ? 1 : 0, rule.schedule, rule.prescriptionRequired ? 1 : 0, rule.classificationVerified ? 1 : 0, rule.storageClass, rule.source, rule.verifiedAt, rule.createdBy, rule.createdAt)
    }
    db.prepare('DELETE FROM catalogue_field_provenance WHERE product_id = ?').run(productId)
    for (const prov of target.provenance) {
      writeProvenanceSnapshot(db, {
        storeId, productId, field: prov.field, value: prov.value,
        sourceKind: 'rollback', sourceLabel: `Rollback to version ${targetVersion}`, sourceRef: `version:${targetVersion}`, sourceVersion: String(targetVersion),
        verified: prov.verified, verifiedBy: prov.verifiedBy, verifiedAt: prov.verifiedAt,
        recordedBy: ctx.actor.userId, recordedAt: nowIso, updatedAt: nowIso,
      })
    }
    const recorded = recordCatalogueVersion(db, {
      storeId, productId, changeType: 'rollback', now, restoredFromVersion: targetVersion,
      origin: { sourceKind: 'rollback', sourceLabel: `Rollback to version ${targetVersion}`, sourceRef: `version:${targetVersion}`, sourceVersion: String(targetVersion), actorUserId: ctx.actor.userId, reason, changeType: 'rollback' },
    })
    writeAudit(db, {
      storeId,
      actorUserId: ctx.actor.userId,
      action: 'catalogue.version.rolled_back',
      entityType: 'product',
      entityId: productId,
      before: { version: currentVersion, skuCode: product.sku_code, name: product.name },
      after: { version: recorded.version, restoredFromVersion: targetVersion, changedFields: recorded.diff.map((entry) => entry.path) },
      reason,
      metadata: { restoredVersion: targetVersion, newVersion: recorded.version },
      now,
    })
    return { productId, previousVersion: currentVersion, newVersion: recorded.version, restoredFromVersion: targetVersion, diff: recorded.diff, provenance: getProductProvenance(ctx, productId) }
  })
}

// ─────────────────────────────── overview ───────────────────────────────────

export function getCatalogueProvenanceOverview(ctx: ServiceContext): Record<string, unknown> {
  assertPermission(ctx, 'catalog.read')
  return withImmediate(ctx.db, () => {
    const db = ctx.db
    const storeId = ctx.actor.storeId
    const now = ctx.now()
    const products = db.prepare('SELECT id FROM products WHERE store_id = ? ORDER BY name COLLATE NOCASE ASC').all(storeId) as Array<{ id: string }>
    for (const product of products) ensureProductHistory(db, storeId, product.id, now)
    const batches = (db.prepare('SELECT * FROM catalogue_import_batches WHERE store_id = ? ORDER BY received_at DESC, rowid DESC LIMIT 8').all(storeId) as unknown as BatchRow[]).map((batch) => mapBatch(db, batch))
    const lastVerified = db.prepare('SELECT MAX(verified_at) AS at FROM catalogue_field_provenance WHERE store_id = ? AND verified = 1').get(storeId) as { at: string | null } | undefined
    const lastRuleVerified = db.prepare('SELECT MAX(verified_at) AS at FROM product_rules WHERE store_id = ? AND verified_at IS NOT NULL').get(storeId) as { at: string | null } | undefined
    const lastVerifiedAt = [lastVerified?.at ?? null, lastRuleVerified?.at ?? null].filter((value): value is string => Boolean(value)).sort().at(-1) ?? null
    const lastProvenanceAt = db.prepare('SELECT MAX(recorded_at) AS at FROM catalogue_field_provenance WHERE store_id = ?').get(storeId) as { at: string | null } | undefined
    const pendingReviews = Number((db.prepare("SELECT COUNT(*) AS c FROM catalogue_review_items WHERE store_id = ? AND status = 'pending'").get(storeId) as { c: number }).c)
    const totalBatches = Number((db.prepare('SELECT COUNT(*) AS c FROM catalogue_import_batches WHERE store_id = ?').get(storeId) as { c: number }).c)
    const unverifiedCount = Number(
      (db.prepare("SELECT COUNT(DISTINCT product_id) AS c FROM catalogue_field_provenance WHERE store_id = ? AND field = 'classificationVerified' AND verified = 0").get(storeId) as { c: number }).c,
    )
    return {
      businessDate: businessDate(ctx),
      lastVerifiedAt,
      lastProvenanceAt: lastProvenanceAt?.at ?? null,
      pendingReviewCount: pendingReviews,
      totalBatches,
      sources: {
        signedPackage: 'Ed25519-signed .phup catalogue package (vendor trust anchors; duplicate/stale version refused)',
        manualFeed: 'Authorised catalogue feed imported as a versioned JSON batch',
      },
      counts: { products: products.length, unverifiedClassificationProducts: unverifiedCount },
      batches,
      stateDefinitions: {
        applied: 'Every row applied or matched the stored record; no held or rejected rows.',
        partially_applied: 'Some rows applied and some are held for review or were rejected; see rejectedRows and reviews.',
        awaiting_review: 'No row was applied; rows are waiting in the reviewer queue (new variants, conflicts, unverified restrictions).',
        rejected: 'No row was applied or held; every row was malformed or refused. Rejected rows are retained for correction.',
      },
    }
  })
}
