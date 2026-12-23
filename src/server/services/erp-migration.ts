/**
 * ON-03 guided legacy ERP migration and reconciliation.
 *
 * Builds on ON-02 (#116): a migration run is a guided wrapper around an ON-02
 * import batch. It adds:
 *   - synthetic legacy ERP source presets + per-file canonical field mapping;
 *   - source fingerprint + duplicate source-document rejection;
 *   - a reconciliation sheet: opening stock valuation, customer dues, supplier
 *     dues, optional stock-quantity/advance controls, explicit discrepancy
 *     resolutions and bill-level liabilities, as of an explicit cutover date;
 *   - a required pre-migration encrypted backup before cutover;
 *   - owner-only cutover through the ON-02 atomic approval (same transaction,
 *     same idempotency-key semantics, same applied-key/content-hash guards);
 *   - an immutable approved cutover report (JSON + CSV) with source provenance;
 *   - an explicit no-undo policy (corrections only through audited workflows).
 *
 * Preview/dry-run is ON-02's rolled-back preview: no product, stock, ledger,
 * audit or applied key is persisted until the owner approves the cutover.
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { Db } from '../db'
import { fromJson, newId, pagination, sha256Hex, stableStringify, toJson, withImmediate } from '../db'
import type { ServiceContext } from '../context'
import { assertPermission, businessDate } from '../context'
import { AppError, badRequest, conflict, notFound, unprocessable } from '../../shared/errors'
import { isIsoDate } from '../../shared/dates'
import { writeAudit } from '../audit'
import {
  IMPORT_DATASETS,
  IMPORT_TEMPLATES,
  approveImportBatch,
  cancelImportBatch,
  createImportBatch,
  getImportBatch,
  inspectImportFile,
  normalizeImportHeader,
  updateImportMapping,
  type ImportBatchResponse,
  type ImportCounts,
  type ImportDataset,
  type ImportFileInput,
  type ImportPreview,
  type Reconciliation,
  type RowIssue,
} from './imports'
import { computeAggregates, countAllTables, createManualBackup } from './backup'

// ---------------------------------------------------------------------------
// Presets and field metadata (synthetic examples only — no vendor credentials)
// ---------------------------------------------------------------------------

export interface MigrationPreset {
  id: string
  name: string
  description: string
  /** Synthetic-only note; presets are column maps, not vendor integrations or endorsements. */
  notes: string[]
  columnMaps: Partial<Record<ImportDataset, Record<string, string>>>
}

const ERP_EXPORT_PRESET: MigrationPreset = {
  id: 'legacy-erp-export',
  name: 'Legacy ERP export — synthetic generic layout',
  description: 'Synthetic legacy ERP export column names (Item ID / Item Code / Vendor ID / Party ID / Lot Key / Doc Key …). No vendor credentials or live connector are involved.',
  notes: [
    'Synthetic example layout for the ON-03 acceptance fixtures; not a claim of compatibility with any specific commercial ERP.',
    'Every mapping is editable per file in the wizard before staging — use the Custom mapping preset for any other export.',
  ],
  columnMaps: {
    products: {
      sourceId: 'Item ID', skuCode: 'Item Code', name: 'Item Name', brand: 'Brand Name', genericName: 'Generic', composition: 'Composition', strength: 'Strength', dosageForm: 'Form', route: 'Route', releaseType: 'Release Type', manufacturer: 'Manufacturer', packSizeBase: 'Pack Size', packLabel: 'Pack', baseUnitLabel: 'Unit', boxesPerCase: 'Boxes Per Case', barcode: 'Barcode', category: 'Category', defaultRack: 'Rack', splittable: 'Splittable', hsn: 'HSN', gstRateBp: 'GST %', taxInclusive: 'Tax Inclusive', schedule: 'Schedule', prescriptionRequired: 'Rx Required', classificationVerified: 'Verified', classificationSource: 'Source', storageClass: 'Storage', aliases: 'Aliases',
    },
    suppliers: {
      sourceId: 'Vendor ID', name: 'Vendor Name', gstin: 'GSTIN', drugLicenceNo: 'Licence No', drugLicenceExpiry: 'Licence Expiry', contactPerson: 'Contact', phone: 'Phone', email: 'Email', address: 'Address', city: 'City', state: 'State', stateCode: 'State Code', paymentTermsDays: 'Credit Days', creditLimitPaise: 'Credit Limit', leadTimeDays: 'Lead Days', returnWindowDays: 'Return Days', returnTermsVerified: 'Returns Verified', notes: 'Remarks',
    },
    customers: {
      sourceId: 'Party ID', name: 'Party Name', phone: 'Mobile', gstin: 'GSTIN', customerType: 'Party Type', stateCode: 'State Code', address: 'Address', creditLimitPaise: 'Credit Limit', consentReminders: 'Consent', notes: 'Remarks',
    },
    opening_lots: {
      lotSourceId: 'Lot Key', productSourceId: 'Item Ref', batchNo: 'Batch No', expiry: 'Expiry', qtyUnits: 'Qty', unitCode: 'Unit', mrpPaise: 'MRP', totalCostPaise: 'Total Cost', rack: 'Rack', supplierSourceId: 'Vendor Ref',
    },
    opening_balances: {
      sourceId: 'Doc Key', partyType: 'Party Kind', partySourceId: 'Party Ref', balancePaise: 'Outstanding', asOfDate: 'As Of', reference: 'Bill Ref', notes: 'Remarks',
    },
  },
}

const CHEMIST_SUITE_PRESET: MigrationPreset = {
  id: 'legacy-chemist-suite',
  name: 'Legacy chemist suite — synthetic example layout',
  description: 'A second synthetic legacy layout with concatenated column names (LegacyProductId / ProductCode / VendorCode / PartyCode / LotId / DocId …) to exercise per-file field mapping.',
  notes: [
    'Synthetic example layout only; no vendor integration, credentials or endorsement.',
    'Column names differ from the generic preset, demonstrating editable per-file field mapping and alias matching.',
  ],
  columnMaps: {
    products: {
      sourceId: 'LegacyProductId', skuCode: 'ProductCode', name: 'ProductName', brand: 'Brand', genericName: 'GenericName', composition: 'Composition', strength: 'Potency', dosageForm: 'DosageForm', manufacturer: 'Manufacturer', packSizeBase: 'PackSize', packLabel: 'PackDescription', baseUnitLabel: 'BaseUnit', boxesPerCase: 'BoxesPerCase', barcode: 'Barcode', category: 'Category', defaultRack: 'DefaultRack', splittable: 'Splittable', hsn: 'HSNCode', gstRateBp: 'GSTRate', taxInclusive: 'TaxInclusive', schedule: 'DrugSchedule', prescriptionRequired: 'Prescription', classificationVerified: 'ClassificationVerified', classificationSource: 'ClassificationSource', storageClass: 'StorageClass', aliases: 'Aliases',
    },
    suppliers: {
      sourceId: 'VendorCode', name: 'VendorName', gstin: 'GSTIN', drugLicenceNo: 'LicenceNumber', drugLicenceExpiry: 'LicenceExpiry', contactPerson: 'ContactName', phone: 'Phone', email: 'Email', address: 'Address', city: 'City', state: 'State', stateCode: 'StateCode', paymentTermsDays: 'CreditDays', creditLimitPaise: 'CreditLimit', leadTimeDays: 'LeadTimeDays', returnWindowDays: 'ReturnWindowDays', returnTermsVerified: 'ReturnTermsVerified', notes: 'Notes',
    },
    customers: {
      sourceId: 'PartyCode', name: 'PartyName', phone: 'Mobile', gstin: 'GSTIN', customerType: 'PartyType', stateCode: 'StateCode', address: 'Address', creditLimitPaise: 'CreditLimit', consentReminders: 'Consent', notes: 'Notes',
    },
    opening_lots: {
      lotSourceId: 'LotId', productSourceId: 'ProductRef', batchNo: 'Batch', expiry: 'ExpiryDate', qtyUnits: 'Quantity', unitCode: 'Unit', mrpPaise: 'MRP', totalCostPaise: 'TotalCost', rack: 'Rack', supplierSourceId: 'VendorRef',
    },
    opening_balances: {
      sourceId: 'DocId', partyType: 'PartyType', partySourceId: 'PartyRef', balancePaise: 'Balance', asOfDate: 'AsOfDate', reference: 'DocumentRef', notes: 'Narration',
    },
  },
}

export const MIGRATION_PRESETS: MigrationPreset[] = [ERP_EXPORT_PRESET, CHEMIST_SUITE_PRESET]

/**
 * ON-04 (#145): PKS Stockist backup preflight preset. Not listed in the CSV/XLSX preset
 * dropdown (the PKS preflight panel drives it); `findPreset` resolves it for the normal ON-03
 * migration run created from a reconciled PKS dry run.
 */
export const PKS_MIGRATION_PRESET_ID = 'pks-stockist-v26.03-v1'
export const PKS_MIGRATION_PRESET_NAME = 'PKS Stockist v26.03 backup (read-only preflight)'
const PKS_BACKUP_PRESET: MigrationPreset = {
  id: PKS_MIGRATION_PRESET_ID,
  name: PKS_MIGRATION_PRESET_NAME,
  description: 'Read-only PKS Stockist v26.03 DBF backup preflight — versioned mapping pks-stockist-v26.03-v1. The backup is read locally; nothing is uploaded.',
  notes: [
    'Read-only local backup preflight for authorised PKS backups; no vendor credentials, network call or source write.',
    'PKS has no drug-schedule field: imported product masters are staged as unverified / prescription-required pending pharmacist classification review; nothing posts on a dry run.',
  ],
  columnMaps: {},
}

export interface MigrationFieldMeta {
  key: string
  label: string
  required: boolean
  note: string
}

export function listMigrationPresets(): {
  items: MigrationPreset[]
  datasets: readonly ImportDataset[]
  fields: Record<ImportDataset, MigrationFieldMeta[]>
  guidance: string[]
} {
  const fields = Object.fromEntries(
    IMPORT_DATASETS.map((dataset) => [
      dataset,
      IMPORT_TEMPLATES[dataset].columns.map((c) => ({ key: c.key, label: c.label, required: Boolean(c.required), note: c.note })),
    ]),
  ) as Record<ImportDataset, MigrationFieldMeta[]>
  return {
    items: MIGRATION_PRESETS,
    datasets: IMPORT_DATASETS,
    fields,
    guidance: [
      'All presets and fixtures are synthetic example layouts. No vendor credentials, cloud connection or live ERP connector is used.',
      'Choose a preset, upload the export files, then inspect the per-file field mapping; every canonical field can be re-mapped to another source column before staging.',
      'Unmapped/unknown source columns are ignored; required canonical fields without a mapped source column block staging with MIGRATION_COLUMN_MAPPING_INCOMPLETE.',
    ],
  }
}

// ---------------------------------------------------------------------------
// Expected totals, resolutions and reconciliation metadata
// ---------------------------------------------------------------------------

export const MIGRATION_EXPECTED_KEYS = ['openingStockValuePaise', 'customerDuesPaise', 'supplierDuesPaise', 'openingStockBaseQty', 'supplierAdvancesPaise', 'customerAdvancesPaise'] as const
export type MigrationExpectedKey = (typeof MIGRATION_EXPECTED_KEYS)[number]
export const MIGRATION_REQUIRED_EXPECTED_KEYS: MigrationExpectedKey[] = ['openingStockValuePaise', 'customerDuesPaise', 'supplierDuesPaise']
export type MigrationExpected = Record<MigrationExpectedKey, number | null>

export interface MigrationMetricDefinition {
  key: MigrationExpectedKey
  label: string
  required: boolean
  unit: 'paise' | 'base_units'
  basis: string
}

export const MIGRATION_METRICS: MigrationMetricDefinition[] = [
  { key: 'openingStockValuePaise', label: 'Opening stock valuation', required: true, unit: 'paise', basis: 'Sum of each opening lot’s rounded landed-cost valuation (roundHalfUp(landedCostMicros × qtyBase, 1,000,000)) in the ON-02 preview.' },
  { key: 'customerDuesPaise', label: 'Customer dues (receivable)', required: true, unit: 'paise', basis: 'Positive opening customer balances in the opening balances file — money customers owe the store. Customer advances are tracked separately.' },
  { key: 'supplierDuesPaise', label: 'Supplier dues (payable)', required: true, unit: 'paise', basis: 'Positive opening supplier balances in the opening balances file — money the store owes suppliers. Supplier advances are tracked separately.' },
  { key: 'openingStockBaseQty', label: 'Opening stock base quantity', required: false, unit: 'base_units', basis: 'Optional control: total opening lot base units (packs/boxes converted through the product pack hierarchy).' },
  { key: 'supplierAdvancesPaise', label: 'Supplier advances', required: false, unit: 'paise', basis: 'Optional control: absolute value of negative supplier opening balances (advances in the store’s favour).' },
  { key: 'customerAdvancesPaise', label: 'Customer advances', required: false, unit: 'paise', basis: 'Optional control: absolute value of negative customer opening balances (customer advances / unapplied credits).' },
]

export interface MigrationExpectedState {
  expected: MigrationExpected
  resolutions: Record<string, string>
}

export function emptyExpected(): MigrationExpected {
  return { openingStockValuePaise: null, customerDuesPaise: null, supplierDuesPaise: null, openingStockBaseQty: null, supplierAdvancesPaise: null, customerAdvancesPaise: null }
}

function expectedMetric(key: string): MigrationMetricDefinition {
  const def = MIGRATION_METRICS.find((metric) => metric.key === key)
  if (!def) throw badRequest('INVALID_EXPECTED_FIELD', `Unknown reconciliation field "${key}"`, { field: key, allowed: MIGRATION_EXPECTED_KEYS })
  return def
}

/** Merge a partial expected-totals input onto the existing values; null/'' clears, negatives/fractions are rejected. */
export function parseExpectedInput(input: unknown, base: MigrationExpected): MigrationExpected {
  const out: MigrationExpected = { ...base }
  if (input === undefined || input === null) return out
  if (typeof input !== 'object' || Array.isArray(input)) throw badRequest('VALIDATION_ERROR', 'expected must be an object of reconciliation totals')
  for (const [key, raw] of Object.entries(input as Record<string, unknown>)) {
    const def = expectedMetric(key)
    if (raw === undefined) continue
    if (raw === null || raw === '') {
      out[def.key] = null
      continue
    }
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || !Number.isSafeInteger(raw)) {
      throw badRequest('INVALID_EXPECTED_TOTAL', `${def.label} must be a non-negative whole ${def.unit === 'paise' ? 'paise amount' : 'base quantity'}`, { field: key })
    }
    out[def.key] = raw
  }
  return out
}

/** Merge per-metric discrepancy resolutions (non-empty text required to accept a mismatch); ''/null clears. */
export function parseResolutionsInput(input: unknown, base: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = { ...base }
  if (input === undefined || input === null) return out
  if (typeof input !== 'object' || Array.isArray(input)) throw badRequest('VALIDATION_ERROR', 'resolutions must be an object keyed by reconciliation metric')
  for (const [key, raw] of Object.entries(input as Record<string, unknown>)) {
    expectedMetric(key)
    if (raw === undefined) continue
    if (raw === null || String(raw).trim() === '') {
      delete out[key]
      continue
    }
    if (typeof raw !== 'string') throw badRequest('VALIDATION_ERROR', 'A discrepancy resolution must be text', { field: key })
    const text = raw.trim()
    if (text.length > 500) throw badRequest('VALIDATION_ERROR', 'A discrepancy resolution must be at most 500 characters', { field: key })
    out[key] = text
  }
  return out
}

function loadExpectedState(run: MigrationRunRow): MigrationExpectedState {
  const parsed = fromJson<{ expected?: Partial<MigrationExpected>; resolutions?: Record<string, string> } | null>(run.expected_json, null)
  const expected = emptyExpected()
  for (const key of MIGRATION_EXPECTED_KEYS) {
    const value = parsed?.expected?.[key]
    if (typeof value === 'number' && Number.isInteger(value) && value >= 0) expected[key] = value
  }
  const resolutions: Record<string, string> = {}
  for (const [key, value] of Object.entries(parsed?.resolutions ?? {})) {
    if (MIGRATION_EXPECTED_KEYS.includes(key as MigrationExpectedKey) && typeof value === 'string' && value.trim() !== '') resolutions[key] = value.trim()
  }
  return { expected, resolutions }
}

// ---------------------------------------------------------------------------
// Rows and views
// ---------------------------------------------------------------------------

export interface MigrationRunRow {
  id: string
  store_id: string
  import_batch_id: string
  status: 'staged' | 'approved' | 'cancelled'
  preset_id: string | null
  preset_name: string | null
  source_label: string | null
  as_of_date: string
  source_fingerprint: string
  files_json: string
  expected_json: string
  pre_backup_json: string | null
  report_json: string | null
  notes: string | null
  created_by: string
  created_at: string
  updated_at: string
  approved_by: string | null
  approved_at: string | null
  cancelled_by: string | null
  cancelled_at: string | null
}

export interface MigrationFileRecord {
  dataset: ImportDataset
  filename: string
  format: 'csv' | 'xlsx'
  sha256: string
  sizeBytes: number
  rowCount: number
  columnMap: Record<string, string>
  presetId: string | null
}

export interface PreMigrationBackupSnapshot {
  runId: string
  kind: string
  filename: string
  archivePath: string | null
  archiveSha256: string | null
  sizeBytes: number
  status: string
  verifiedAt: string | null
  createdAt: string
  createdBy: string
  /** Hash of migration inputs at backup time (source fingerprint, mapping, as-of, expected totals, resolutions). */
  stateFingerprint?: string
  /** Hash of business row counts + reconciliation aggregates at backup time (excludes control/audit/migration tables). */
  dataStamp?: string
}

export interface MigrationView {
  id: string
  status: 'staged' | 'approved' | 'cancelled'
  importBatchId: string
  presetId: string | null
  presetName: string | null
  sourceLabel: string | null
  asOfDate: string
  sourceFingerprint: string
  notes: string | null
  files: MigrationFileRecord[]
  expected: MigrationExpected
  resolutions: Record<string, string>
  preMigrationBackup: PreMigrationBackupSnapshot | null
  createdBy: string
  createdAt: string
  updatedAt: string
  approvedBy: string | null
  approvedAt: string | null
  cancelledBy: string | null
  cancelledAt: string | null
}

export interface MigrationReconciliationRow {
  key: MigrationExpectedKey
  label: string
  required: boolean
  unit: 'paise' | 'base_units'
  basis: string
  expected: number | null
  actual: number
  difference: number | null
  status: 'matched' | 'discrepancy' | 'incomplete' | 'not_checked'
  resolution: string | null
  resolved: boolean
}

export interface MigrationBillLiability {
  sourceId: string
  partyType: 'supplier' | 'customer'
  partyId: string | null
  partyName: string | null
  document: string
  docDate: string
  reference: string | null
  amountPaise: number
  direction: 'customer_receivable' | 'supplier_payable' | 'customer_advance' | 'supplier_advance'
}

export interface MigrationReconciliationAssessment {
  asOfDate: string
  rows: MigrationReconciliationRow[]
  expectedComplete: boolean
  matchedCount: number
  discrepancyCount: number
  resolvedDiscrepancyCount: number
  unresolvedDiscrepancyCount: number
  billLevelLiabilities: MigrationBillLiability[]
  stockValuation: { lotCount: number; qtyBase: number; totalCostPaise: number; valuationPaise: number }
  duplicateSourceDocument: {
    sourceFingerprint: string
    approvedMigrationId: string | null
    approvedImportBatchId: string | null
    otherStagedMigrationId: string | null
  }
  preMigrationBackup: PreMigrationBackupSnapshot | null
  definitions: string[]
}

export interface MigrationCutoverReport {
  schemaVersion: 1
  status: 'draft' | 'approved'
  migrationId: string
  storeId: string
  storeName: string | null
  generatedAt: string
  asOfDate: string
  preset: { id: string | null; name: string | null }
  sourceLabel: string | null
  sourceFingerprint: string
  files: MigrationFileRecord[]
  reconciliation: {
    rows: MigrationReconciliationRow[]
    stockValuation: MigrationReconciliationAssessment['stockValuation']
    billLevelLiabilities: MigrationBillLiability[]
    expectedComplete: boolean
    matchedCount: number
    discrepancyCount: number
    resolvedDiscrepancyCount: number
    unresolvedDiscrepancyCount: number
    totalsBasis: string[]
  }
  applied: Reconciliation
  appliedPreview: boolean
  counts: ImportCounts
  cutover: {
    approvedAt: string | null
    approvedBy: string | null
    approvedByDisplayName: string | null
    migrationAuditEventId: string | null
    importApprovalAuditEventId: string | null
    preMigrationBackup: PreMigrationBackupSnapshot | null
    noUndoPolicy: string
  }
  blockingIssues: RowIssue[]
  statement: string
}

export interface MigrationDetail {
  migration: MigrationView
  preview: ImportPreview | null
  reconciliation: MigrationReconciliationAssessment | null
  blockingIssues: RowIssue[]
  canApprove: boolean
  report: MigrationCutoverReport | null
}

export interface MigrationListResponse {
  items: Array<MigrationView & { fileCount: number; rowCount: number; reconciliation: { openingStockValuePaise: number; customerDuesPaise: number; supplierDuesPaise: number; resolvedDiscrepancies: number } | null }>
  total: number
  limit: number
  offset: number
}

export interface MigrationInspectFileInput {
  dataset: ImportDataset | string
  filename: string
  contentBase64: string
  columnMap?: Record<string, string> | null
}

export interface MigrationInspectFileResult {
  dataset: ImportDataset
  filename: string
  format: 'csv' | 'xlsx'
  headerRow: number
  headers: string[]
  dataRowCount: number
  mapping: Record<string, string>
  suggestedMapping: Record<string, string>
  missingRequiredFields: string[]
  missingRequiredColumns: string[]
  unmatchedExplicitFields: Array<{ field: string; label: string }>
  unmappedSourceHeaders: string[]
  canStage: boolean
}

export interface MigrationInspectResult {
  preset: { id: string | null; name: string }
  files: MigrationInspectFileResult[]
  canStage: boolean
}

export interface CreateMigrationInput {
  presetId?: string | null
  files: MigrationInspectFileInput[]
  asOfDate?: string | null
  sourceLabel?: string | null
  notes?: string | null
  expected?: Record<string, unknown> | null
  resolutions?: Record<string, unknown> | null
}

export interface ReconciliationUpdateInput {
  asOfDate?: string | null
  expected?: Record<string, unknown> | null
  resolutions?: Record<string, unknown> | null
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function cleanText(value: unknown): string | null {
  if (value === undefined || value === null) return null
  const s = String(value).trim()
  return s === '' ? null : s
}

function decodeSourceBase64(value: unknown): Buffer {
  if (typeof value !== 'string' || value.trim() === '') throw unprocessable('MALFORMED_IMPORT_FILE', 'contentBase64 is required for every source file')
  const compact = value.replace(/\s+/g, '')
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(compact)) throw unprocessable('MALFORMED_IMPORT_FILE', 'The source file content is not valid base64')
  const bytes = Buffer.from(compact, 'base64')
  if (bytes.length === 0) throw unprocessable('MALFORMED_IMPORT_FILE', 'The selected source file is empty')
  return bytes
}

function findPreset(presetId: string | null | undefined): MigrationPreset | null {
  const id = cleanText(presetId)
  if (!id || id === 'custom') return null
  if (id === PKS_MIGRATION_PRESET_ID) return PKS_BACKUP_PRESET
  const preset = MIGRATION_PRESETS.find((item) => item.id === id)
  if (!preset) throw badRequest('UNKNOWN_MIGRATION_PRESET', `Unknown migration preset "${id}"`, { presetId: id, allowed: ['custom', ...MIGRATION_PRESETS.map((p) => p.id)] })
  return preset
}

function validateExplicitColumnMap(dataset: ImportDataset, explicit: Record<string, string> | null | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  if (!explicit) return out
  if (typeof explicit !== 'object' || Array.isArray(explicit)) throw badRequest('INVALID_COLUMN_MAPPING', 'columnMap must be an object of canonical field → source header label')
  const known = new Set(IMPORT_TEMPLATES[dataset].columns.map((c) => c.key))
  const seenHeaders = new Map<string, string>()
  for (const [key, value] of Object.entries(explicit)) {
    if (!known.has(key)) throw badRequest('INVALID_COLUMN_MAPPING', `Unknown ${dataset} field "${key}" in column mapping`, { dataset, field: key, reason: 'UNKNOWN_FIELD' })
    if (value === null || value === undefined || String(value).trim() === '') continue
    const label = String(value).trim()
    const normalized = normalizeImportHeader(label)
    if (!normalized) throw badRequest('INVALID_COLUMN_MAPPING', `Column mapping for ${dataset}.${key} needs a usable source header label`, { dataset, field: key, reason: 'EMPTY_SOURCE_LABEL' })
    const previous = seenHeaders.get(normalized)
    if (previous) {
      throw badRequest('INVALID_COLUMN_MAPPING', `Column mapping for ${dataset} maps both "${previous}" and "${key}" to the same source header "${label}"; each canonical field needs its own source column`, { dataset, fields: [previous, key], sourceLabel: label, reason: 'DUPLICATE_SOURCE_HEADER' })
    }
    seenHeaders.set(normalized, key)
    out[key] = label
  }
  return out
}

function effectiveColumnMap(dataset: ImportDataset, preset: MigrationPreset | null, explicit: Record<string, string> | null | undefined): Record<string, string> {
  const merged: Record<string, string> = { ...(preset?.columnMaps[dataset] ?? {}) }
  const overrides = validateExplicitColumnMap(dataset, explicit)
  for (const [key, value] of Object.entries(overrides)) merged[key] = value
  return merged
}

function validateAsOfDate(ctx: ServiceContext, value: unknown): string {
  const bd = businessDate(ctx)
  const text = cleanText(value)
  if (!text) return bd
  if (!isIsoDate(text)) throw badRequest('INVALID_AS_OF_DATE', 'As-of date must be a real ISO date (YYYY-MM-DD)', { field: 'asOfDate' })
  if (text > bd) throw badRequest('INVALID_AS_OF_DATE', `As-of date ${text} cannot be after the store business date ${bd}`, { field: 'asOfDate', businessDate: bd })
  return text
}

function loadMigrationRun(ctx: ServiceContext, migrationId: string): MigrationRunRow {
  const row = ctx.db.prepare('SELECT * FROM migration_runs WHERE id = ? AND store_id = ?').get(migrationId, ctx.actor.storeId) as MigrationRunRow | undefined
  if (!row) throw notFound('Migration run')
  return row
}

function mapMigrationView(run: MigrationRunRow): MigrationView {
  const state = loadExpectedState(run)
  return {
    id: run.id,
    status: run.status,
    importBatchId: run.import_batch_id,
    presetId: run.preset_id,
    presetName: run.preset_name,
    sourceLabel: run.source_label,
    asOfDate: run.as_of_date,
    sourceFingerprint: run.source_fingerprint,
    notes: run.notes,
    files: fromJson<MigrationFileRecord[]>(run.files_json, []),
    expected: state.expected,
    resolutions: state.resolutions,
    preMigrationBackup: fromJson<PreMigrationBackupSnapshot | null>(run.pre_backup_json, null),
    createdBy: run.created_by,
    createdAt: run.created_at,
    updatedAt: run.updated_at,
    approvedBy: run.approved_by,
    approvedAt: run.approved_at,
    cancelledBy: run.cancelled_by,
    cancelledAt: run.cancelled_at,
  }
}

function actualTotalsFrom(preview: ImportPreview): Record<MigrationExpectedKey, number> {
  const r = preview.reconciliation
  return {
    openingStockValuePaise: r.openingLots.valuationPaise,
    customerDuesPaise: r.openingBalances.customerReceivablePaise,
    supplierDuesPaise: r.openingBalances.supplierPayablePaise,
    openingStockBaseQty: r.openingLots.qtyBase,
    supplierAdvancesPaise: r.openingBalances.supplierAdvancePaise,
    customerAdvancesPaise: r.openingBalances.customerAdvancePaise,
  }
}

function billDirection(partyType: 'supplier' | 'customer', amountPaise: number): MigrationBillLiability['direction'] {
  if (partyType === 'supplier') return amountPaise >= 0 ? 'supplier_payable' : 'supplier_advance'
  return amountPaise >= 0 ? 'customer_receivable' : 'customer_advance'
}

// ---------------------------------------------------------------------------
// Inspection: suggested/edited per-file canonical field mapping
// ---------------------------------------------------------------------------

export function inspectMigrationSources(ctx: ServiceContext, input: { presetId?: string | null; files: MigrationInspectFileInput[] }): MigrationInspectResult {
  assertPermission(ctx, 'purchase.import')
  const preset = findPreset(input?.presetId)
  const files = Array.isArray(input?.files) ? input.files : []
  if (files.length === 0) throw badRequest('VALIDATION_ERROR', 'At least one source export file is required to inspect field mappings')
  if (files.length > 10) throw unprocessable('IMPORT_TOO_MANY_FILES', 'At most 10 source files can be inspected in one migration', { files: files.length })
  const results: MigrationInspectFileResult[] = []
  for (const file of files) {
    const dataset = file?.dataset
    if (typeof dataset !== 'string' || !(IMPORT_DATASETS as readonly string[]).includes(dataset)) {
      throw badRequest('INVALID_DATASET', `dataset must be one of: ${IMPORT_DATASETS.join(', ')}`, { dataset })
    }
    const ds = dataset as ImportDataset
    const filename = String(file?.filename ?? '').trim()
    if (!filename) throw badRequest('VALIDATION_ERROR', 'filename is required for every source file')
    if (file?.columnMap && typeof file.columnMap !== 'object') throw badRequest('INVALID_COLUMN_MAPPING', 'columnMap must be an object of canonical field → source header label')
    const explicit = validateExplicitColumnMap(ds, file?.columnMap)
    const bytes = decodeSourceBase64(file?.contentBase64)
    const inspected = inspectImportFile(filename, bytes)
    const headers = inspected.headers
    const normToHeader = new Map<string, string>()
    for (const header of headers) {
      const norm = normalizeImportHeader(header)
      if (norm && !normToHeader.has(norm)) normToHeader.set(norm, header)
    }
    const presetMap = preset?.columnMaps[ds] ?? {}
    const fields = IMPORT_TEMPLATES[ds].columns
    const suggestedMapping: Record<string, string> = {}
    const mapping: Record<string, string> = {}
    const unmatchedExplicitFields: Array<{ field: string; label: string }> = []
    for (const field of fields) {
      const candidates: string[] = []
      if (presetMap[field.key]) candidates.push(presetMap[field.key])
      candidates.push(field.label, ...(field.aliases ?? []), field.key)
      let suggested: string | null = null
      for (const candidate of candidates) {
        const hit = normToHeader.get(normalizeImportHeader(candidate))
        if (hit) {
          suggested = hit
          break
        }
      }
      if (suggested) suggestedMapping[field.key] = suggested
      const hasExplicit = Object.prototype.hasOwnProperty.call(explicit, field.key)
      if (hasExplicit) {
        const label = explicit[field.key]
        const hit = normToHeader.get(normalizeImportHeader(label))
        if (hit) mapping[field.key] = hit
        else unmatchedExplicitFields.push({ field: field.key, label })
      } else if (suggested) {
        mapping[field.key] = suggested
      }
    }
    const requiredFields = fields.filter((field) => field.required)
    const missingRequiredFields = requiredFields.filter((field) => !mapping[field.key]).map((field) => field.key)
    const missingRequiredColumns = requiredFields.filter((field) => !mapping[field.key]).map((field) => field.label)
    const used = new Set(Object.values(mapping).map((header) => normalizeImportHeader(header)))
    const unmappedSourceHeaders = headers.filter((header) => !used.has(normalizeImportHeader(header)))
    results.push({
      dataset: ds,
      filename,
      format: inspected.format,
      headerRow: inspected.headerRow,
      headers,
      dataRowCount: inspected.dataRowCount,
      mapping,
      suggestedMapping,
      missingRequiredFields,
      missingRequiredColumns,
      unmatchedExplicitFields,
      unmappedSourceHeaders,
      canStage: missingRequiredFields.length === 0 && unmatchedExplicitFields.length === 0,
    })
  }
  return { preset: { id: preset?.id ?? null, name: preset?.name ?? 'Custom field mapping' }, files: results, canStage: results.every((file) => file.canStage) }
}

// ---------------------------------------------------------------------------
// Reconciliation assessment
// ---------------------------------------------------------------------------

function findApprovedDuplicateFor(db: Db, storeId: string, run: MigrationRunRow): { migrationId: string | null; importBatchId: string | null } {
  const otherMigration = db
    .prepare("SELECT id FROM migration_runs WHERE store_id = ? AND source_fingerprint = ? AND status = 'approved' AND id <> ? LIMIT 1")
    .get(storeId, run.source_fingerprint, run.id) as { id: string } | undefined
  const otherBatch = db
    .prepare("SELECT id FROM import_batches WHERE store_id = ? AND content_hash = ? AND status = 'approved' AND id <> ? LIMIT 1")
    .get(storeId, run.source_fingerprint, run.import_batch_id) as { id: string } | undefined
  return { migrationId: otherMigration?.id ?? null, importBatchId: otherBatch?.id ?? null }
}

/** Any other staged run with the same fingerprint (for the informational duplicateSourceDocument field). */
function findAnyOtherStagedFor(db: Db, storeId: string, run: MigrationRunRow): { id: string } | undefined {
  return db
    .prepare("SELECT id FROM migration_runs WHERE store_id = ? AND source_fingerprint = ? AND status = 'staged' AND id <> ? ORDER BY rowid ASC LIMIT 1")
    .get(storeId, run.source_fingerprint, run.id) as { id: string } | undefined
}

/**
 * Earliest staged run wins: a later staged migration for the same source
 * fingerprint is blocked until the earlier one is cancelled (or becomes the
 * approved run, in which case the approved-duplicate guard blocks it).
 */
function findEarlierStagedDuplicateFor(db: Db, storeId: string, run: MigrationRunRow): { id: string } | undefined {
  return db
    .prepare(
      `SELECT m.id FROM migration_runs m
       WHERE m.store_id = ? AND m.source_fingerprint = ? AND m.status = 'staged' AND m.id <> ?
         AND m.rowid < (SELECT rowid FROM migration_runs WHERE id = ? AND store_id = ?)
       ORDER BY m.rowid ASC LIMIT 1`,
    )
    .get(storeId, run.source_fingerprint, run.id, run.id, storeId) as { id: string } | undefined
}

/**
 * Tables excluded from the pre-migration backup business-data stamp: control /
 * audit / staging / session tables that legitimately change while a migration
 * is prepared or approved. Everything else (masters, stock, ledger, sales,
 * purchases, payments, expenses, shifts, attachments, users, settings, ...) is
 * included through countAllTables + computeAggregates.
 */
const MIGRATION_DATA_STAMP_EXCLUDED = new Set([
  'audit_events',
  'idempotency_keys',
  'backups',
  'backup_settings',
  'migration_runs',
  'import_applied_items',
  'import_batches',
  'import_rows',
  'schema_migrations',
  'sessions',
  'pairing_challenges',
  'devices',
  'update_log',
  'outbox',
])

/** Stable hash of business row counts + stock/sales/ledger/attachment aggregates at backup time. */
export function migrationDataStamp(db: Db): string {
  const counts = countAllTables(db)
  const filtered: Record<string, number> = {}
  for (const name of Object.keys(counts).sort()) {
    if (!MIGRATION_DATA_STAMP_EXCLUDED.has(name)) filtered[name] = counts[name]
  }
  return sha256Hex(stableStringify({ counts: filtered, aggregates: computeAggregates(db) }))
}

/** Hash of the migration's final inputs at backup time: source files, mapping, as-of, expected totals and resolutions. */
export function migrationStateFingerprint(db: Db, run: MigrationRunRow): string {
  const batch = db.prepare('SELECT mapping_json FROM import_batches WHERE id = ? AND store_id = ?').get(run.import_batch_id, run.store_id) as { mapping_json: string } | undefined
  let mapping: unknown = {}
  try {
    mapping = JSON.parse(batch?.mapping_json ?? '{}')
  } catch {
    mapping = batch?.mapping_json ?? ''
  }
  const state = loadExpectedState(run)
  return sha256Hex(stableStringify({ migrationId: run.id, sourceFingerprint: run.source_fingerprint, asOfDate: run.as_of_date, expected: state.expected, resolutions: state.resolutions, mapping }))
}

interface BackupGateState {
  snapshot: PreMigrationBackupSnapshot | null
  issue: RowIssue | null
}

/**
 * Verify that the recorded pre-migration backup is a usable, fresh recovery
 * point: same-store normal backup row, completed/verified, matching snapshot /
 * row archive identity, archive file exists + readable + size/SHA-256 match,
 * no migration-input changes and no business-data changes since the backup.
 */
function backupGateState(ctx: ServiceContext, run: MigrationRunRow): BackupGateState {
  const snapshot = fromJson<PreMigrationBackupSnapshot | null>(run.pre_backup_json, null)
  if (!snapshot?.runId) {
    return {
      snapshot: null,
      issue: {
        code: 'PRE_MIGRATION_BACKUP_REQUIRED',
        message: 'Create a pre-migration backup before approving cutover. There is no undo for an approved migration; the encrypted backup is the documented recovery path.',
        details: { action: 'POST /api/migrations/:id/backup (owner; backup.manage)' },
      },
    }
  }
  const invalid = (reason: string, extra: Record<string, unknown> = {}): BackupGateState => ({
    snapshot,
    issue: {
      code: 'PRE_MIGRATION_BACKUP_INVALID',
      message: `The recorded pre-migration backup is not a usable recovery point (${reason.toLowerCase().replaceAll('_', ' ')}). Create a fresh pre-migration backup before approving cutover.`,
      details: { reason, backupRunId: snapshot.runId, ...extra, hint: 'POST /api/migrations/:id/backup creates a fresh verified backup of the current database.' },
    },
  })
  const row = ctx.db
    .prepare('SELECT id, store_id, kind, filename, sha256, size_bytes, status, archive_path FROM backups WHERE id = ? AND store_id = ?')
    .get(snapshot.runId, ctx.actor.storeId) as
    | { id: string; store_id: string; kind: string; filename: string; sha256: string; size_bytes: number; status: string; archive_path: string | null }
    | undefined
  if (!row) return invalid('BACKUP_ROW_MISSING', { storeId: ctx.actor.storeId })
  if (!['completed', 'verified'].includes(row.status)) return invalid('BACKUP_NOT_COMPLETED', { status: row.status })
  if (!['manual', 'scheduled-daily', 'scheduled-hourly'].includes(row.kind)) return invalid('UNSUPPORTED_BACKUP_KIND', { kind: row.kind, hint: 'Use a normal manual/scheduled backup; pre-restore safety archives cannot be used as a pre-migration backup.' })
  if (row.archive_path !== snapshot.archivePath || row.sha256 !== snapshot.archiveSha256 || Number(row.size_bytes) !== snapshot.sizeBytes || row.filename !== snapshot.filename) {
    return invalid('BACKUP_SNAPSHOT_MISMATCH', { rowArchivePath: row.archive_path, snapshotArchivePath: snapshot.archivePath })
  }
  if (!snapshot.archivePath) return invalid('BACKUP_ARCHIVE_PATH_MISSING')
  let fileStat: { isFile: () => boolean; size: number }
  try {
    fileStat = statSync(snapshot.archivePath)
  } catch {
    return invalid('BACKUP_ARCHIVE_MISSING', { archivePath: snapshot.archivePath })
  }
  if (!fileStat.isFile()) return invalid('BACKUP_ARCHIVE_NOT_FILE', { archivePath: snapshot.archivePath })
  if (Number(fileStat.size) !== snapshot.sizeBytes) {
    return invalid('BACKUP_ARCHIVE_SIZE_MISMATCH', { archivePath: snapshot.archivePath, expectedBytes: snapshot.sizeBytes, actualBytes: Number(fileStat.size) })
  }
  let actualSha: string
  try {
    actualSha = sha256Hex(readFileSync(snapshot.archivePath))
  } catch {
    return invalid('BACKUP_ARCHIVE_UNREADABLE', { archivePath: snapshot.archivePath })
  }
  if (actualSha !== snapshot.archiveSha256 || actualSha !== row.sha256) {
    return invalid('BACKUP_ARCHIVE_HASH_MISMATCH', { archivePath: snapshot.archivePath, expectedSha256: snapshot.archiveSha256, actualSha256: actualSha, rowSha256: row.sha256 })
  }
  // Freshness 1: migration inputs (mapping / as-of / expected / resolutions) must not change after the backup.
  const stateFingerprint = migrationStateFingerprint(ctx.db, run)
  if (!snapshot.stateFingerprint || snapshot.stateFingerprint !== stateFingerprint) {
    return {
      snapshot,
      issue: {
        code: 'PRE_MIGRATION_BACKUP_STALE',
        message: 'Migration inputs (mapping, as-of date, expected totals or discrepancy resolutions) changed after the pre-migration backup was taken. Create a fresh pre-migration backup after the final inputs and before approval.',
        details: { reason: 'MIGRATION_INPUTS_CHANGED', backupRunId: snapshot.runId, hint: 'POST /api/migrations/:id/backup must be run again after the final mapping/reconciliation edits.' },
      },
    }
  }
  // Freshness 2: any business data posting after the backup makes the recovery point stale (restoring would lose it).
  const dataStamp = migrationDataStamp(ctx.db)
  if (!snapshot.dataStamp || snapshot.dataStamp !== dataStamp) {
    return {
      snapshot,
      issue: {
        code: 'PRE_MIGRATION_BACKUP_STALE',
        message: 'Business data changed after the pre-migration backup was taken (stock, ledger, sales, purchases, expenses or other business rows). Restoring this backup would lose those postings; create a fresh pre-migration backup immediately before approval.',
        details: { reason: 'BUSINESS_DATA_CHANGED', backupRunId: snapshot.runId, recordedDataStamp: snapshot.dataStamp ?? null, currentDataStamp: dataStamp, hint: 'POST /api/migrations/:id/backup creates a fresh backup immediately before cutover.' },
      },
    }
  }
  const usable: PreMigrationBackupSnapshot = {
    ...snapshot,
    kind: row.kind,
    filename: row.filename,
    archivePath: row.archive_path,
    archiveSha256: row.sha256,
    sizeBytes: Number(row.size_bytes),
    status: row.status,
    verifiedAt: snapshot.verifiedAt,
    dataStamp,
    stateFingerprint,
  }
  return { snapshot: usable, issue: null }
}

/** Raw recorded snapshot for approved runs (already cut over: same-key replay must not require backup freshness/file checks). */
function recordedBackupSnapshot(run: MigrationRunRow): PreMigrationBackupSnapshot | null {
  return fromJson<PreMigrationBackupSnapshot | null>(run.pre_backup_json, null)
}

const NO_UNDO_POLICY =
  'An approved migration cutover is immutable and cannot be undone or deleted from the migration screen. Corrections use the existing audited stock/ledger workflows (cycle counts and approved adjustments, quarantine/recall, supplier credits/claims, ledger corrections). To retry a failed cutover after an operator-level inconsistency, restore the pre-migration encrypted backup through Settings → Backup & restore first, take a fresh pre-migration backup of the restored state, then retry the staged cutover (or cancel it and stage a corrected new migration). Approval is atomic: an interrupted approval rolls back in place and can be retried with the same idempotency key.'

/**
 * ON-04 (#145): a PKS-staged migration can only be cut over after BOTH the owner and the accountant have
 * recorded explicit review acknowledgements on the local preflight sidecar (`/pks-preflight/review`).
 * The acknowledgement is local evidence and never posts; this gate sits on top of the normal ON-03
 * backup + expected-control + duplicate-source checks (it does not weaken any of them).
 */
interface PksReviewGateState {
  satisfied: boolean
  missingRoles: Array<'owner' | 'accountant'>
  sidecarPresent: boolean
}

function pksReviewGate(ctx: ServiceContext, run: { id: string; preset_id: string | null }): PksReviewGateState {
  if (run.preset_id !== PKS_MIGRATION_PRESET_ID) return { satisfied: true, missingRoles: [], sidecarPresent: false }
  let sidecar: { reviewAcknowledgements?: Array<{ actorRole?: string }> } | null = null
  try {
    if (/^[A-Za-z0-9_-]{4,80}$/.test(run.id)) {
      const path = join(ctx.dataDir, 'pks-preflight', `${run.id}.json`)
      if (existsSync(path)) sidecar = JSON.parse(readFileSync(path, 'utf8')) as { reviewAcknowledgements?: Array<{ actorRole?: string }> }
    }
  } catch {
    sidecar = null
  }
  const acks = Array.isArray(sidecar?.reviewAcknowledgements) ? sidecar!.reviewAcknowledgements! : []
  const roles = new Set(acks.map((ack) => ack?.actorRole).filter((role): role is string => typeof role === 'string'))
  const missingRoles = (['owner', 'accountant'] as const).filter((role) => !roles.has(role))
  return { satisfied: missingRoles.length === 0, missingRoles: [...missingRoles], sidecarPresent: Boolean(sidecar) }
}

function assessMigration(ctx: ServiceContext, run: MigrationRunRow, preview: ImportPreview | null): { reconciliation: MigrationReconciliationAssessment | null; blockingIssues: RowIssue[]; canApprove: boolean } {
  const blockingIssues: RowIssue[] = []
  const state = loadExpectedState(run)
  const backupState: BackupGateState = run.status === 'staged' ? backupGateState(ctx, run) : { snapshot: recordedBackupSnapshot(run), issue: null }
  if (run.status === 'cancelled') {
    return { reconciliation: null, blockingIssues: [{ code: 'MIGRATION_CANCELLED', message: 'This migration batch was cancelled; stage a new migration with corrected files.' }], canApprove: false }
  }
  if (!preview) {
    return { reconciliation: null, blockingIssues: [{ code: 'MIGRATION_PREVIEW_UNAVAILABLE', message: 'The migration preview is not available; reopen the migration or stage a new one.' }], canApprove: false }
  }
  const duplicate = findApprovedDuplicateFor(ctx.db, ctx.actor.storeId, run)
  const staged = run.status === 'staged' ? findAnyOtherStagedFor(ctx.db, ctx.actor.storeId, run) : undefined
  const earlierStaged = run.status === 'staged' ? findEarlierStagedDuplicateFor(ctx.db, ctx.actor.storeId, run) : undefined
  const actual = actualTotalsFrom(preview)
  const rows: MigrationReconciliationRow[] = MIGRATION_METRICS.map((metric) => {
    const expectedValue = state.expected[metric.key]
    const resolution = state.resolutions[metric.key] ?? null
    const actualValue = actual[metric.key]
    if (expectedValue === null || expectedValue === undefined) {
      return {
        key: metric.key,
        label: metric.label,
        required: metric.required,
        unit: metric.unit,
        basis: metric.basis,
        expected: null,
        actual: actualValue,
        difference: null,
        status: metric.required ? 'incomplete' : 'not_checked',
        resolution,
        resolved: !metric.required,
      }
    }
    const difference = actualValue - expectedValue
    const matched = difference === 0
    const status: MigrationReconciliationRow['status'] = matched ? 'matched' : 'discrepancy'
    const resolved = matched || Boolean(resolution)
    return {
      key: metric.key,
      label: metric.label,
      required: metric.required,
      unit: metric.unit,
      basis: metric.basis,
      expected: expectedValue,
      actual: actualValue,
      difference,
      status,
      resolution,
      resolved,
    }
  })
  const expectedComplete = rows.every((row) => !row.required || row.expected !== null)
  const discrepancies = rows.filter((row) => row.status === 'discrepancy')
  const unresolved = rows.filter((row) => !row.resolved)
  const missingRequired = rows.filter((row) => row.status === 'incomplete')

  const billLevelLiabilities: MigrationBillLiability[] = preview.reconciliation.openingBalances.items
    .map((item) => ({
      sourceId: item.sourceId,
      partyType: item.partyType,
      partyId: item.partyId,
      partyName: item.partyName,
      document: item.docNo,
      docDate: item.docDate,
      reference: item.reference,
      amountPaise: item.amountPaise,
      direction: billDirection(item.partyType, item.amountPaise),
    }))
    .sort((a, b) => a.partyType.localeCompare(b.partyType) || String(a.partyName ?? '').localeCompare(String(b.partyName ?? '')) || a.docDate.localeCompare(b.docDate) || a.document.localeCompare(b.document))

  const reconciliation: MigrationReconciliationAssessment = {
    asOfDate: run.as_of_date,
    rows,
    expectedComplete,
    matchedCount: rows.filter((row) => row.status === 'matched').length,
    discrepancyCount: discrepancies.length,
    resolvedDiscrepancyCount: discrepancies.filter((row) => row.resolved).length,
    unresolvedDiscrepancyCount: unresolved.length,
    billLevelLiabilities,
    stockValuation: {
      lotCount: preview.reconciliation.openingLots.count,
      qtyBase: preview.reconciliation.openingLots.qtyBase,
      totalCostPaise: preview.reconciliation.openingLots.totalCostPaise,
      valuationPaise: preview.reconciliation.openingLots.valuationPaise,
    },
    duplicateSourceDocument: {
      sourceFingerprint: run.source_fingerprint,
      approvedMigrationId: duplicate.migrationId,
      approvedImportBatchId: duplicate.importBatchId,
      otherStagedMigrationId: staged?.id ?? null,
    },
    preMigrationBackup: backupState.snapshot,
    definitions: [
      'Expected totals come from the legacy ERP cutover/Trial Balance and are entered by the migration owner; actual totals are computed from the dry-run ON-02 preview of exactly these source files.',
      ...MIGRATION_METRICS.map((metric) => `${metric.label}: ${metric.basis}`),
      'A mismatch is a discrepancy, not an automatic failure: every discrepancy needs an explicit written resolution before the owner can approve cutover. Missing required expected totals block approval (incomplete balances).',
      'Bill-level liabilities are each opening-balance ledger reference (party, document/reference, as-of date, signed amount) that will post; no payment or allocation is created.',
    ],
  }

  if (run.status === 'staged') {
    for (const issue of preview.batchIssues) blockingIssues.push(issue)
    if (preview.summary.blockingRows > 0) {
      blockingIssues.push({ code: 'UNRESOLVED_IMPORT_ROWS', message: `${preview.summary.blockingRows} preview row(s) are invalid, duplicate or unmatched. Fix the source file or map source IDs before cutover.`, details: { counts: preview.counts, blockedDatasets: preview.summary.blockedDatasets } })
    }
    if (!preview.summary.canApprove && preview.batchIssues.length === 0 && preview.summary.blockingRows === 0) {
      blockingIssues.push({ code: 'IMPORT_NOT_READY', message: 'The underlying opening-import preview is not ready for approval.', details: { summary: preview.summary } })
    }
  }
  if (duplicate.migrationId || duplicate.importBatchId) {
    blockingIssues.push({
      code: 'DUPLICATE_SOURCE_DOCUMENT',
      message: `These exact source files were already cut over (${duplicate.migrationId ? `migration ${duplicate.migrationId.slice(0, 8)}` : `import batch ${duplicate.importBatchId?.slice(0, 8)}`}). A source document can be cut over only once.`,
      details: { sourceFingerprint: run.source_fingerprint, approvedMigrationId: duplicate.migrationId, approvedImportBatchId: duplicate.importBatchId },
    })
  }
  if (earlierStaged) {
    blockingIssues.push({
      code: 'DUPLICATE_STAGED_MIGRATION',
      message: `Another staged migration (${earlierStaged.id.slice(0, 8)}) already uses these exact source files and was staged earlier. The earliest staged run wins: cancel the duplicate staged migration or approve/use that one; this later run cannot be cut over while the earlier staged run exists.`,
      details: { sourceFingerprint: run.source_fingerprint, otherStagedMigrationId: earlierStaged.id, hint: 'Cancel the duplicate staged migration through /api/migrations/:id/cancel to unblock this later run.' },
    })
  }
  if (!expectedComplete) {
    blockingIssues.push({
      code: 'RECONCILIATION_INCOMPLETE',
      message: `Expected legacy totals are incomplete: ${missingRequired.map((row) => row.label).join(', ')}. Enter all required expected totals from the legacy cutover report.`,
      details: { missingKeys: missingRequired.map((row) => row.key), missingLabels: missingRequired.map((row) => row.label) },
    })
  }
  for (const row of discrepancies) {
    if (!row.resolved) {
      blockingIssues.push({
        code: 'RECONCILIATION_DISCREPANCY_UNRESOLVED',
        message: `${row.label} does not reconcile: expected ${row.expected}, actual ${row.actual} (difference ${row.difference}). Record an explicit discrepancy resolution before cutover.`,
        details: { key: row.key, label: row.label, expected: row.expected, actual: row.actual, difference: row.difference },
      })
    }
  }
  const laterBillDates = billLevelLiabilities.filter((bill) => bill.docDate > run.as_of_date)
  if (laterBillDates.length > 0) {
    blockingIssues.push({
      code: 'BALANCE_AS_OF_AFTER_CUTOVER',
      message: `${laterBillDates.length} opening balance bill(s) are dated after the migration as-of date ${run.as_of_date}; opening balances must be as of or before cutover.`,
      details: { asOfDate: run.as_of_date, bills: laterBillDates.map((bill) => ({ sourceId: bill.sourceId, partyType: bill.partyType, document: bill.document, docDate: bill.docDate })) },
    })
  }
  if (run.status === 'staged') {
    const pksGate = pksReviewGate(ctx, run)
    if (!pksGate.satisfied) {
      blockingIssues.push({
        code: 'PKS_REVIEW_ACK_REQUIRED',
        message: `PKS dry run requires recorded owner AND accountant review acknowledgements before cutover (missing: ${pksGate.missingRoles.join(', ')}). Review the local exception drilldown, mapping, classification and same-date source reports, then record both acknowledgements.`,
        details: { missingRoles: pksGate.missingRoles, sidecarPresent: pksGate.sidecarPresent, hint: 'POST /api/migrations/:id/pks-preflight/review as owner and as accountant; acknowledgements are local evidence only and never post.' },
      })
    }
  }
  if (run.status === 'staged' && backupState.issue) blockingIssues.push(backupState.issue)
  const canApprove = run.status === 'staged' && blockingIssues.length === 0
  return { reconciliation, blockingIssues, canApprove }
}

// ---------------------------------------------------------------------------
// Cutover report
// ---------------------------------------------------------------------------

function storeNameOf(ctx: ServiceContext): string | null {
  const row = ctx.db.prepare('SELECT name FROM stores WHERE id = ?').get(ctx.actor.storeId) as { name: string } | undefined
  return row?.name ?? null
}

function buildCutoverReport(
  ctx: ServiceContext,
  run: MigrationRunRow,
  preview: ImportPreview,
  reconciliation: MigrationReconciliationAssessment,
  input: {
    status: 'draft' | 'approved'
    blockingIssues: RowIssue[]
    cutover: Partial<MigrationCutoverReport['cutover']>
  },
): MigrationCutoverReport {
  const state = loadExpectedState(run)
  const files = fromJson<MigrationFileRecord[]>(run.files_json, [])
  const rows = reconciliation.rows
  const unresolved = rows.filter((row) => !row.resolved).length
  const unresolvedDiscrepancies = rows.filter((row) => row.status === 'discrepancy' && !row.resolved).length
  const providedControls = rows.filter((row) => row.expected !== null)
  const resolvedProvidedControls = providedControls.filter((row) => row.resolved)
  return {
    schemaVersion: 1,
    status: input.status,
    migrationId: run.id,
    storeId: ctx.actor.storeId,
    storeName: storeNameOf(ctx),
    generatedAt: ctx.now().toISOString(),
    asOfDate: run.as_of_date,
    preset: { id: run.preset_id, name: run.preset_name },
    sourceLabel: run.source_label,
    sourceFingerprint: run.source_fingerprint,
    files,
    reconciliation: {
      rows,
      stockValuation: reconciliation.stockValuation,
      billLevelLiabilities: reconciliation.billLevelLiabilities,
      expectedComplete: reconciliation.expectedComplete,
      matchedCount: reconciliation.matchedCount,
      discrepancyCount: reconciliation.discrepancyCount,
      resolvedDiscrepancyCount: reconciliation.resolvedDiscrepancyCount,
      unresolvedDiscrepancyCount: reconciliation.unresolvedDiscrepancyCount,
      totalsBasis: reconciliation.definitions,
    },
    applied: preview.reconciliation,
    appliedPreview: input.status !== 'approved',
    counts: preview.counts,
    cutover: {
      approvedAt: input.cutover.approvedAt ?? null,
      approvedBy: input.cutover.approvedBy ?? null,
      approvedByDisplayName: input.cutover.approvedByDisplayName ?? null,
      migrationAuditEventId: input.cutover.migrationAuditEventId ?? null,
      importApprovalAuditEventId: input.cutover.importApprovalAuditEventId ?? null,
      preMigrationBackup: input.cutover.preMigrationBackup ?? reconciliation.preMigrationBackup,
      noUndoPolicy: NO_UNDO_POLICY,
    },
    blockingIssues: input.blockingIssues,
    statement:
      input.status === 'approved'
        ? `Cutover approved at ${input.cutover.approvedAt ?? ''}: opening stock, customer dues and supplier dues reconciled at as-of ${run.as_of_date} (${resolvedProvidedControls.length}/${providedControls.length} provided controls resolved; ${unresolvedDiscrepancies} unresolved discrepancies). Source fingerprint ${run.source_fingerprint}.`
        : `DRAFT — not approved. ${unresolved} unresolved reconciliation control(s); ${input.blockingIssues.length} blocking issue(s). Nothing has been posted.`,
  }
}

function csvCell(value: unknown): string {
  let s = String(value ?? '')
  // CSV formula-injection guard: spreadsheet apps treat cells starting with a
  // formula trigger as code. Plain signed numbers (amounts/differences) are
  // left numeric; any other formula-looking text is neutralised with a leading
  // apostrophe before RFC-4180 quoting.
  if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(?:\.\d+)?$/.test(s)) s = `'${s}`
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

function rupees(paise: number | null | undefined): string {
  if (paise === null || paise === undefined) return ''
  const negative = paise < 0
  const abs = Math.abs(paise)
  return `${negative ? '-' : ''}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`
}

/** Render the cutover report (draft or approved) as a local CSV download. */
export function renderMigrationReportCsv(report: MigrationCutoverReport): string {
  const lines: string[] = []
  const push = (...cells: unknown[]) => lines.push(cells.map(csvCell).join(','))
  push('ON-03 legacy ERP migration cutover report')
  push('Status', report.status === 'approved' ? 'APPROVED' : 'DRAFT — NOT APPROVED')
  push('Migration ID', report.migrationId)
  push('Store', report.storeName ?? '')
  push('As-of date', report.asOfDate)
  push('Preset', report.preset.name ?? 'Custom field mapping')
  push('Source label', report.sourceLabel ?? '')
  push('Source fingerprint', report.sourceFingerprint)
  push('Generated at', report.generatedAt)
  push('Approved at', report.cutover.approvedAt ?? '')
  push('Approved by', report.cutover.approvedByDisplayName ?? report.cutover.approvedBy ?? '')
  push('Pre-migration backup', report.cutover.preMigrationBackup?.filename ?? '')
  push('Pre-migration backup SHA-256', report.cutover.preMigrationBackup?.archiveSha256 ?? '')
  push('Migration audit event', report.cutover.migrationAuditEventId ?? '')
  push('Statement', report.statement)
  push('')
  push('Reconciliation')
  push('Metric', 'Required', 'Expected', 'Actual', 'Difference (actual - expected)', 'Status', 'Resolution', 'Resolved')
  for (const row of report.reconciliation.rows) {
    push(row.label, row.required ? 'yes' : 'no', row.expected === null ? '' : row.unit === 'paise' ? rupees(row.expected) : row.expected, row.unit === 'paise' ? rupees(row.actual) : row.actual, row.difference === null ? '' : row.unit === 'paise' ? rupees(row.difference) : row.difference, row.status, row.resolution ?? '', row.resolved ? 'yes' : 'no')
  }
  push('Matched controls', report.reconciliation.matchedCount)
  push('Discrepancies', report.reconciliation.discrepancyCount)
  push('Resolved discrepancies', report.reconciliation.resolvedDiscrepancyCount)
  push('Unresolved discrepancies', report.reconciliation.unresolvedDiscrepancyCount)
  push('')
  push('Opening stock valuation')
  push('Opening lots', report.reconciliation.stockValuation.lotCount)
  push('Opening base units', report.reconciliation.stockValuation.qtyBase)
  push('Total input cost (Rs)', rupees(report.reconciliation.stockValuation.totalCostPaise))
  push('Opening valuation (Rs)', rupees(report.reconciliation.stockValuation.valuationPaise))
  push('')
  push('Bill-level liabilities')
  push('Party type', 'Party', 'Document', 'Document date', 'Amount (Rs)', 'Direction', 'Reference', 'Source ID')
  for (const bill of report.reconciliation.billLevelLiabilities) {
    push(bill.partyType, bill.partyName ?? '', bill.document, bill.docDate, rupees(bill.amountPaise), bill.direction, bill.reference ?? '', bill.sourceId)
  }
  push('')
  push('Source files and field mapping')
  push('Dataset', 'File', 'Format', 'Rows', 'SHA-256', 'Preset', 'Field mapping (canonical=source header)')
  for (const file of report.files) {
    push(file.dataset, file.filename, file.format, file.rowCount, file.sha256, file.presetId ?? 'custom', Object.entries(file.columnMap).map(([k, v]) => `${k}=${v}`).join('; '))
  }
  push('')
  push('Imported opening records')
  push('Dataset', 'Source ID', 'Created/Reused', 'Detail')
  for (const product of report.applied.products.created) push('products', product.sourceId, 'created', `${product.skuCode} — ${product.name}`)
  for (const product of report.applied.products.reused) push('products', product.sourceId, 'reused', `${product.skuCode} — ${product.name}`)
  for (const supplier of report.applied.suppliers.created) push('suppliers', supplier.sourceId, 'created', `${supplier.code} — ${supplier.name}`)
  for (const supplier of report.applied.suppliers.reused) push('suppliers', supplier.sourceId, 'reused', `${supplier.code} — ${supplier.name}`)
  for (const customer of report.applied.customers.created) push('customers', customer.sourceId, 'created', customer.name)
  for (const customer of report.applied.customers.reused) push('customers', customer.sourceId, 'reused', customer.name)
  for (const lot of report.applied.openingLots.items) push('opening_lots', lot.sourceId, 'posted', `${lot.batchNo}; ${lot.qtyBase} base units; expires ${lot.expiryDate}; MRP ${rupees(lot.mrpPaise)}; valuation ${rupees(lot.valuationPaise)}`)
  for (const balance of report.applied.openingBalances.items) push('opening_balances', balance.sourceId, 'posted', `${balance.partyType} ${balance.partyName ?? ''}; ${balance.docNo}; ${balance.docDate}; ${rupees(balance.amountPaise)}`)
  push('')
  push('Blocking issues (draft only)')
  for (const issue of report.blockingIssues) push(issue.code, issue.message)
  push('')
  push('No-undo policy', report.cutover.noUndoPolicy)
  return `${lines.join('\r\n')}\r\n`
}

// ---------------------------------------------------------------------------
// Public service API: create / get / list / mapping / reconciliation
// ---------------------------------------------------------------------------

export function createMigration(ctx: ServiceContext, input: CreateMigrationInput): MigrationDetail {
  assertPermission(ctx, 'purchase.import')
  return withImmediate(ctx.db, () => {
    const files = Array.isArray(input?.files) ? input.files : []
    if (files.length === 0) throw badRequest('VALIDATION_ERROR', 'At least one legacy ERP export file is required', { fields: ['files'] })
    if (files.length > 10) throw unprocessable('IMPORT_TOO_MANY_FILES', 'At most 10 source files can be staged in one migration', { files: files.length })
    const preset = findPreset(input.presetId)
    const asOfDate = validateAsOfDate(ctx, input.asOfDate)
    const expected = parseExpectedInput(input.expected, emptyExpected())
    const resolutions = parseResolutionsInput(input.resolutions, {})
    const prepared: Array<{ dataset: ImportDataset; filename: string; contentBase64: string; columnMap: Record<string, string> }> = []
    for (const file of files) {
      const dataset = file?.dataset
      if (typeof dataset !== 'string' || !(IMPORT_DATASETS as readonly string[]).includes(dataset)) {
        throw badRequest('INVALID_DATASET', `dataset must be one of: ${IMPORT_DATASETS.join(', ')}`, { dataset })
      }
      const ds = dataset as ImportDataset
      const filename = String(file?.filename ?? '').trim()
      if (!filename) throw badRequest('VALIDATION_ERROR', 'filename is required for every source file')
      if (typeof file?.contentBase64 !== 'string' || file.contentBase64.trim() === '') throw badRequest('VALIDATION_ERROR', `contentBase64 is required for ${filename}`)
      const columnMap = effectiveColumnMap(ds, preset, file?.columnMap)
      prepared.push({ dataset: ds, filename, contentBase64: file.contentBase64, columnMap })
    }

    let batchResp: ImportBatchResponse
    try {
      batchResp = createImportBatch(ctx, {
        files: prepared.map((file): ImportFileInput => ({ dataset: file.dataset, filename: file.filename, contentBase64: file.contentBase64, columnMap: Object.keys(file.columnMap).length > 0 ? file.columnMap : undefined })),
        sourceLabel: cleanText(input.sourceLabel) ?? 'Legacy ERP migration',
        notes: cleanText(input.notes),
      })
    } catch (error) {
      if (error instanceof AppError && error.code === 'IMPORT_HEADERS_UNRECOGNIZED') {
        throw unprocessable('MIGRATION_COLUMN_MAPPING_INCOMPLETE', 'The source files could not be mapped to canonical fields. Inspect the files, map every required field to a source column, then stage the migration again.', {
          ...(typeof error.details === 'object' && error.details !== null ? (error.details as Record<string, unknown>) : {}),
          hint: 'POST /api/migrations/inspect returns detected source headers and suggested per-file mappings; send the edited mapping as files[].columnMap.',
        })
      }
      throw error
    }

    const sourceFingerprint = batchResp.batch.contentHash
    const duplicateMigration = ctx.db
      .prepare("SELECT id, approved_at FROM migration_runs WHERE store_id = ? AND source_fingerprint = ? AND status = 'approved' LIMIT 1")
      .get(ctx.actor.storeId, sourceFingerprint) as { id: string; approved_at: string | null } | undefined
    const duplicateImport = ctx.db
      .prepare("SELECT id FROM import_batches WHERE store_id = ? AND content_hash = ? AND status = 'approved' AND id <> ? LIMIT 1")
      .get(ctx.actor.storeId, sourceFingerprint, batchResp.batch.id) as { id: string } | undefined
    if (duplicateMigration || duplicateImport) {
      throw conflict('DUPLICATE_SOURCE_DOCUMENT', 'These exact source files were already cut over. A legacy source document can be migrated only once; stage a corrected/new export instead.', {
        sourceFingerprint,
        approvedMigrationId: duplicateMigration?.id ?? null,
        approvedImportBatchId: duplicateImport?.id ?? null,
        hint: 'If the previous cutover is wrong, follow the no-undo policy: restore the pre-migration backup, correct the export, and stage a new migration.',
      })
    }

    const fileRecords: MigrationFileRecord[] = batchResp.batch.files.map((file, index) => ({
      dataset: file.dataset,
      filename: file.filename,
      format: file.format,
      sha256: file.sha256,
      sizeBytes: file.sizeBytes,
      rowCount: file.rowCount,
      columnMap: file.columnMap ?? prepared[index]?.columnMap ?? {},
      presetId: preset?.id ?? null,
    }))
    const id = newId()
    const now = ctx.now()
    const iso = now.toISOString()
    ctx.db
      .prepare(
        `INSERT INTO migration_runs(id, store_id, import_batch_id, status, preset_id, preset_name, source_label, as_of_date, source_fingerprint, files_json, expected_json, notes, created_by, created_at, updated_at)
         VALUES (?, ?, ?, 'staged', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        ctx.actor.storeId,
        batchResp.batch.id,
        preset?.id ?? null,
        preset?.name ?? 'Custom field mapping',
        batchResp.batch.sourceLabel,
        asOfDate,
        sourceFingerprint,
        toJson(fileRecords),
        toJson({ expected, resolutions }),
        cleanText(input.notes),
        ctx.actor.userId,
        iso,
        iso,
      )
    writeAudit(ctx.db, {
      storeId: ctx.actor.storeId,
      actorUserId: ctx.actor.userId,
      action: 'migration.created',
      entityType: 'migration_run',
      entityId: id,
      after: {
        importBatchId: batchResp.batch.id,
        presetId: preset?.id ?? null,
        asOfDate,
        sourceFingerprint,
        files: fileRecords,
        expected,
        rowCount: batchResp.batch.rowCount,
      },
      now,
    })
    return getMigration(ctx, id)
  })
}

export function getMigration(ctx: ServiceContext, migrationId: string): MigrationDetail {
  assertPermission(ctx, 'purchase.import')
  const run = loadMigrationRun(ctx, migrationId)
  const batchResp = getImportBatch(ctx, run.import_batch_id)
  const preview = batchResp.preview
  const assessment = assessMigration(ctx, run, preview)
  let report: MigrationCutoverReport | null = null
  if (run.status === 'approved') {
    report = fromJson<MigrationCutoverReport | null>(run.report_json, null)
  } else if (preview && assessment.reconciliation) {
    report = buildCutoverReport(ctx, run, preview, assessment.reconciliation, { status: 'draft', blockingIssues: assessment.blockingIssues, cutover: {} })
  }
  return {
    migration: mapMigrationView(run),
    preview,
    reconciliation: assessment.reconciliation,
    blockingIssues: assessment.blockingIssues,
    canApprove: assessment.canApprove,
    report,
  }
}

export function listMigrations(ctx: ServiceContext, query: { status?: string; limit?: number; offset?: number } = {}): MigrationListResponse {
  assertPermission(ctx, 'purchase.import')
  const { limit, offset } = pagination({ limit: query.limit, offset: query.offset })
  const where: string[] = ['store_id = ?']
  const params: unknown[] = [ctx.actor.storeId]
  if (query.status) {
    if (!['staged', 'approved', 'cancelled'].includes(query.status)) throw badRequest('INVALID_STATUS', 'status must be staged, approved or cancelled')
    where.push('status = ?')
    params.push(query.status)
  }
  const whereSql = where.join(' AND ')
  const total = Number((ctx.db.prepare(`SELECT COUNT(*) AS c FROM migration_runs WHERE ${whereSql}`).get(...(params as never[])) as { c: number }).c)
  const rows = ctx.db
    .prepare(`SELECT * FROM migration_runs WHERE ${whereSql} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`)
    .all(...(params as never[]), limit, offset) as unknown as MigrationRunRow[]
  const items = rows.map((run) => {
    const view = mapMigrationView(run)
    const report = fromJson<MigrationCutoverReport | null>(run.report_json, null)
    return {
      ...view,
      fileCount: view.files.length,
      rowCount: view.files.reduce((sum, file) => sum + file.rowCount, 0),
      reconciliation: report
        ? {
            openingStockValuePaise: report.reconciliation.stockValuation.valuationPaise,
            customerDuesPaise: report.reconciliation.rows.find((row) => row.key === 'customerDuesPaise')?.actual ?? 0,
            supplierDuesPaise: report.reconciliation.rows.find((row) => row.key === 'supplierDuesPaise')?.actual ?? 0,
            resolvedDiscrepancies: report.reconciliation.resolvedDiscrepancyCount,
          }
        : null,
    }
  })
  return { items, total, limit, offset }
}

export function updateMigrationMapping(ctx: ServiceContext, migrationId: string, input: { mapping?: Record<string, Record<string, string | null>> }): MigrationDetail {
  assertPermission(ctx, 'purchase.import')
  return withImmediate(ctx.db, () => {
    const run = loadMigrationRun(ctx, migrationId)
    if (run.status !== 'staged') throw conflict('MIGRATION_NOT_EDITABLE', `Source-ID mapping can only be changed while a migration is staged (this migration is ${run.status})`, { status: run.status })
    const beforeMapping = getImportBatch(ctx, run.import_batch_id).batch.mapping
    updateImportMapping(ctx, run.import_batch_id, input, { viaMigration: true })
    const afterMapping = getImportBatch(ctx, run.import_batch_id).batch.mapping
    const mappingChanged = stableStringify(beforeMapping) !== stableStringify(afterMapping)
    // Any change to migration inputs invalidates the recorded pre-migration backup: a fresh backup must be taken after the final inputs.
    const backupInvalidated = mappingChanged && Boolean(run.pre_backup_json)
    if (backupInvalidated) {
      ctx.db.prepare('UPDATE migration_runs SET pre_backup_json = NULL, updated_at = ? WHERE id = ? AND store_id = ?').run(ctx.now().toISOString(), migrationId, ctx.actor.storeId)
    } else {
      ctx.db.prepare('UPDATE migration_runs SET updated_at = ? WHERE id = ? AND store_id = ?').run(ctx.now().toISOString(), migrationId, ctx.actor.storeId)
    }
    writeAudit(ctx.db, {
      storeId: ctx.actor.storeId,
      actorUserId: ctx.actor.userId,
      action: 'migration.mapping_updated',
      entityType: 'migration_run',
      entityId: migrationId,
      before: { importBatchId: run.import_batch_id, mapping: beforeMapping, preMigrationBackupRunId: fromJson<PreMigrationBackupSnapshot | null>(run.pre_backup_json, null)?.runId ?? null },
      after: { importBatchId: run.import_batch_id, mapping: afterMapping, backupInvalidated },
      now: ctx.now(),
    })
    return getMigration(ctx, migrationId)
  })
}

export function updateMigrationReconciliation(ctx: ServiceContext, migrationId: string, input: ReconciliationUpdateInput): MigrationDetail {
  assertPermission(ctx, 'purchase.import')
  return withImmediate(ctx.db, () => {
    const run = loadMigrationRun(ctx, migrationId)
    if (run.status !== 'staged') throw conflict('MIGRATION_NOT_EDITABLE', `Reconciliation can only be changed while a migration is staged (this migration is ${run.status}); an approved cutover report is immutable`, { status: run.status })
    const before = loadExpectedState(run)
    const asOfDate = input.asOfDate === undefined ? run.as_of_date : validateAsOfDate(ctx, input.asOfDate)
    const expected = parseExpectedInput(input.expected, before.expected)
    const resolutions = parseResolutionsInput(input.resolutions, before.resolutions)
    const changed = asOfDate !== run.as_of_date || stableStringify(before.expected) !== stableStringify(expected) || stableStringify(before.resolutions) !== stableStringify(resolutions)
    // Any change to migration inputs invalidates the recorded pre-migration backup: a fresh backup must be taken after the final reconciliation.
    const backupInvalidated = changed && Boolean(run.pre_backup_json)
    const now = ctx.now()
    ctx.db
      .prepare('UPDATE migration_runs SET as_of_date = ?, expected_json = ?, pre_backup_json = ?, updated_at = ? WHERE id = ? AND store_id = ?')
      .run(asOfDate, toJson({ expected, resolutions }), backupInvalidated ? null : run.pre_backup_json, now.toISOString(), migrationId, ctx.actor.storeId)
    writeAudit(ctx.db, {
      storeId: ctx.actor.storeId,
      actorUserId: ctx.actor.userId,
      action: 'migration.reconciliation_updated',
      entityType: 'migration_run',
      entityId: migrationId,
      before: { asOfDate: run.as_of_date, expected: before.expected, resolutions: before.resolutions, preMigrationBackupRunId: fromJson<PreMigrationBackupSnapshot | null>(run.pre_backup_json, null)?.runId ?? null },
      after: { asOfDate, expected, resolutions, backupInvalidated },
      now,
    })
    return getMigration(ctx, migrationId)
  })
}

// ---------------------------------------------------------------------------
// Pre-migration backup + approval + cancel
// ---------------------------------------------------------------------------

export interface PreMigrationBackupInput {
  passphrase?: string | null
}

export function createPreMigrationBackup(ctx: ServiceContext, migrationId: string, input: PreMigrationBackupInput = {}): MigrationDetail {
  assertPermission(ctx, 'backup.manage')
  // The encrypted backup snapshot uses VACUUM INTO, which cannot run inside a
  // transaction. Create the backup first (outside any transaction), then record
  // its run reference + audit in a short transaction. A backup that fails leaves
  // the migration staged and untouched.
  const run = loadMigrationRun(ctx, migrationId)
  if (run.status === 'approved') throw conflict('MIGRATION_ALREADY_APPROVED', 'An approved migration is immutable; a fresh pre-migration backup cannot be attached.', { migrationId })
  if (run.status === 'cancelled') throw conflict('MIGRATION_CANCELLED', 'A cancelled migration cannot take a pre-migration backup; stage a new migration.', { migrationId })
  const passphrase = cleanText(input?.passphrase) ?? undefined
  const backup = createManualBackup(ctx, passphrase)
  if (!['completed', 'verified'].includes(backup.status)) {
    throw conflict('PRE_MIGRATION_BACKUP_FAILED', 'The pre-migration backup did not complete; cutover cannot proceed without a verified backup.', { backupRunId: backup.id, status: backup.status })
  }
  return withImmediate(ctx.db, () => {
    const latest = loadMigrationRun(ctx, migrationId)
    if (latest.status === 'approved') throw conflict('MIGRATION_ALREADY_APPROVED', 'The migration was approved while the backup was being created; the backup remains on disk but cannot be attached.', { migrationId })
    if (latest.status === 'cancelled') throw conflict('MIGRATION_CANCELLED', 'The migration was cancelled while the backup was being created.', { migrationId })
    const now = ctx.now()
    const snapshot: PreMigrationBackupSnapshot = {
      runId: backup.id,
      kind: backup.kind,
      filename: backup.filename,
      archivePath: backup.archivePath,
      archiveSha256: backup.archiveSha256,
      sizeBytes: backup.sizeBytes,
      status: backup.status,
      verifiedAt: backup.verifiedAt,
      createdAt: now.toISOString(),
      createdBy: ctx.actor.userId,
      stateFingerprint: migrationStateFingerprint(ctx.db, latest),
      dataStamp: migrationDataStamp(ctx.db),
    }
    ctx.db.prepare('UPDATE migration_runs SET pre_backup_json = ?, updated_at = ? WHERE id = ? AND store_id = ?').run(toJson(snapshot), now.toISOString(), migrationId, ctx.actor.storeId)
    writeAudit(ctx.db, {
      storeId: ctx.actor.storeId,
      actorUserId: ctx.actor.userId,
      action: 'migration.pre_migration_backup_created',
      entityType: 'migration_run',
      entityId: migrationId,
      after: { backup: snapshot, asOfDate: latest.as_of_date, sourceFingerprint: latest.source_fingerprint },
      now,
    })
    return getMigration(ctx, migrationId)
  })
}

export function isFingerprintUniqueError(error: unknown): boolean {
  const message = String((error as { message?: unknown })?.message ?? '')
  return /uq_migration_runs_approved_fingerprint|UNIQUE constraint failed: migration_runs\.store_id, migration_runs\.source_fingerprint/.test(message)
}

export function approveMigration(ctx: ServiceContext, migrationId: string, idempotencyKey: string | undefined): MigrationDetail {
  assertPermission(ctx, 'store.manage')
  const key = String(idempotencyKey ?? '').trim()
  if (!key) throw badRequest('VALIDATION_ERROR', 'An idempotencyKey (body or Idempotency-Key header) is required to approve a migration cutover; retry with the same key to replay safely')
  try {
    return withImmediate(ctx.db, () => {
      const run = loadMigrationRun(ctx, migrationId)
      // Already cut over: same key replays the stored report with no writes; a
      // different key is a migration-specific conflict (never BATCH_ALREADY_APPROVED).
      if (run.status === 'approved') {
        try {
          approveImportBatch(ctx, run.import_batch_id, key, { viaMigration: true })
        } catch (error) {
          if (error instanceof AppError && error.code === 'BATCH_ALREADY_APPROVED') {
            throw conflict('MIGRATION_ALREADY_APPROVED', 'This migration cutover is already approved; no second cutover is possible. Use the original idempotencyKey to replay the stored cutover report.', {
              migrationId,
              approvedAt: run.approved_at,
              importBatchId: run.import_batch_id,
              hint: 'Replay with the original idempotencyKey, or read GET /api/migrations/:id/report for the stored report.',
            })
          }
          throw error
        }
        return getMigration(ctx, migrationId)
      }
      if (run.status === 'cancelled') throw conflict('MIGRATION_CANCELLED', 'A cancelled migration cannot be approved; stage a new migration', { migrationId })
      // Explicit duplicate checks BEFORE the generic !canApprove ordering so the
      // caller gets the specific 409 code for the actual conflict.
      const approvedDuplicate = findApprovedDuplicateFor(ctx.db, ctx.actor.storeId, run)
      if (approvedDuplicate.migrationId || approvedDuplicate.importBatchId) {
        throw conflict('DUPLICATE_SOURCE_DOCUMENT', 'These exact source files were already cut over; a legacy source document can be migrated only once.', {
          sourceFingerprint: run.source_fingerprint,
          approvedMigrationId: approvedDuplicate.migrationId,
          approvedImportBatchId: approvedDuplicate.importBatchId,
          hint: 'If the previous cutover is wrong, follow the no-undo policy: restore the pre-migration backup, correct the export and stage a new migration.',
        })
      }
      const earlierStaged = findEarlierStagedDuplicateFor(ctx.db, ctx.actor.storeId, run)
      if (earlierStaged) {
        throw conflict('DUPLICATE_STAGED_MIGRATION', 'Another staged migration already uses these exact source files and was staged earlier. The earliest staged run wins; cancel the duplicate staged migration or approve that one instead.', {
          sourceFingerprint: run.source_fingerprint,
          migrationId,
          otherStagedMigrationId: earlierStaged.id,
          hint: 'Cancel the earlier duplicate through /api/migrations/:id/cancel to let this later run proceed.',
        })
      }
      const pksGate = pksReviewGate(ctx, run)
      if (!pksGate.satisfied) {
        throw conflict('PKS_REVIEW_ACK_REQUIRED', 'A PKS migration needs recorded owner AND accountant review acknowledgements before cutover. Nothing was posted.', {
          migrationId,
          missingRoles: pksGate.missingRoles,
          sidecarPresent: pksGate.sidecarPresent,
          hint: 'Record both acknowledgements via POST /api/migrations/:id/pks-preflight/review after reviewing the local exception drilldown and same-date source reports.',
        })
      }
      const before = getMigration(ctx, migrationId)
      if (!before.canApprove) {
        throw conflict('MIGRATION_NOT_READY', 'The migration cannot be cut over yet. Resolve every blocking issue (reconciliation, unresolved rows, duplicate source document or pre-migration backup) before approval; nothing was posted.', {
          migrationId,
          blockingIssues: before.blockingIssues,
          reconciliation: before.reconciliation?.rows ?? null,
          expectedComplete: before.reconciliation?.expectedComplete ?? false,
          preMigrationBackup: before.migration.preMigrationBackup,
        })
      }
      // Re-verify the pre-migration backup archive/hash/freshness immediately
      // before the ON-02 approval call (not only during the earlier preview).
      const finalBackupGate = backupGateState(ctx, run)
      if (finalBackupGate.issue) {
        const issue = finalBackupGate.issue
        const code = issue.code === 'PRE_MIGRATION_BACKUP_REQUIRED' ? 'PRE_MIGRATION_BACKUP_INVALID' : issue.code
        throw conflict(code, issue.message, (issue.details ?? {}) as Record<string, unknown>)
      }
      let batchResp: ImportBatchResponse & { preview: ImportPreview }
      try {
        batchResp = approveImportBatch(ctx, run.import_batch_id, key, { viaMigration: true })
      } catch (error) {
        if (error instanceof AppError && error.code === 'DUPLICATE_IMPORT') {
          const details = (error.details ?? {}) as Record<string, unknown>
          throw conflict('DUPLICATE_SOURCE_DOCUMENT', 'An approved opening-import batch already posted identical files; this legacy source document can be migrated only once.', {
            sourceFingerprint: run.source_fingerprint,
            ...details,
          })
        }
        throw error
      }
      const appliedPreview = batchResp.preview
      if (!appliedPreview) throw conflict('MIGRATION_APPROVAL_FAILED', 'The opening-import approval returned no applied preview; nothing was committed.', { migrationId })
      const assessment = assessMigration(ctx, { ...run, status: 'approved' }, appliedPreview)
      if (!assessment.reconciliation) throw conflict('MIGRATION_APPROVAL_FAILED', 'The migration reconciliation could not be assessed after approval; nothing was committed.', { migrationId })
      const now = ctx.now()
      const approvedAt = now.toISOString()
      const user = ctx.db.prepare('SELECT display_name FROM users WHERE id = ?').get(ctx.actor.userId) as { display_name: string } | undefined
      const report = buildCutoverReport(ctx, { ...run, status: 'approved', approved_by: ctx.actor.userId, approved_at: approvedAt }, appliedPreview, assessment.reconciliation, {
        status: 'approved',
        blockingIssues: [],
        cutover: {
          approvedAt,
          approvedBy: ctx.actor.userId,
          approvedByDisplayName: user?.display_name ?? null,
          importApprovalAuditEventId: appliedPreview.result?.auditEventId ?? null,
          preMigrationBackup: assessment.reconciliation.preMigrationBackup,
        },
      })
      const expectedState = loadExpectedState(run)
      // Write the migration audit first to obtain its id, then write the FINAL
      // report + status='approved' in ONE UPDATE. The approved-row immutability
      // trigger therefore never blocks a second report update.
      const auditEventId = writeAudit(ctx.db, {
        storeId: ctx.actor.storeId,
        actorUserId: ctx.actor.userId,
        action: 'migration.approved',
        entityType: 'migration_run',
        entityId: migrationId,
        before: { status: 'staged', sourceFingerprint: run.source_fingerprint, expected: expectedState.expected, resolutions: expectedState.resolutions, preMigrationBackupRunId: finalBackupGate.snapshot?.runId ?? null },
        after: {
          status: 'approved',
          approvedAt,
          sourceFingerprint: run.source_fingerprint,
          presetId: run.preset_id,
          asOfDate: run.as_of_date,
          importBatchId: run.import_batch_id,
          expected: expectedState.expected,
          resolutions: expectedState.resolutions,
          importApprovalAuditEventId: report.cutover.importApprovalAuditEventId,
          reconciliation: report.reconciliation.rows,
          stockValuation: report.reconciliation.stockValuation,
          billLevelLiabilities: report.reconciliation.billLevelLiabilities,
          counts: report.counts,
          applied: report.applied,
          preMigrationBackup: report.cutover.preMigrationBackup,
          report,
          noUndoPolicy: NO_UNDO_POLICY,
        },
        now,
      })
      report.cutover.migrationAuditEventId = auditEventId
      const updated = ctx.db
        .prepare("UPDATE migration_runs SET status = 'approved', approved_by = ?, approved_at = ?, updated_at = ?, report_json = ? WHERE id = ? AND store_id = ? AND status = 'staged'")
        .run(ctx.actor.userId, approvedAt, approvedAt, toJson(report), migrationId, ctx.actor.storeId)
      if (Number(updated.changes ?? 0) !== 1) {
        throw conflict('MIGRATION_APPROVAL_FAILED', 'The migration could not be marked approved; the ON-02 posting and report were rolled back. Refresh and retry with the same key.', { migrationId })
      }
      return getMigration(ctx, migrationId)
    })
  } catch (error) {
    if (error instanceof AppError) throw error
    if (isFingerprintUniqueError(error)) {
      throw conflict('DUPLICATE_SOURCE_DOCUMENT', 'These exact source files were already cut over (approved-source unique index); nothing was posted and no second report was written.', {
        hint: 'Refresh migration history; the earlier approved migration is authoritative. If this cutover is wrong, restore the pre-migration backup and stage a corrected export.',
      })
    }
    throw error
  }
}

export function cancelMigration(ctx: ServiceContext, migrationId: string, input: { reason?: string | null } = {}): MigrationDetail {
  assertPermission(ctx, 'purchase.import')
  return withImmediate(ctx.db, () => {
    const run = loadMigrationRun(ctx, migrationId)
    if (run.status === 'approved') throw conflict('MIGRATION_ALREADY_APPROVED', 'An approved cutover is immutable and cannot be cancelled; follow the no-undo policy for corrections.', { migrationId })
    if (run.status === 'cancelled') return getMigration(ctx, migrationId)
    cancelImportBatch(ctx, run.import_batch_id, { reason: cleanText(input?.reason) ?? 'Migration cancelled before cutover' }, { viaMigration: true })
    const now = ctx.now()
    ctx.db.prepare("UPDATE migration_runs SET status = 'cancelled', cancelled_by = ?, cancelled_at = ?, updated_at = ? WHERE id = ? AND store_id = ? AND status = 'staged'").run(ctx.actor.userId, now.toISOString(), now.toISOString(), migrationId, ctx.actor.storeId)
    writeAudit(ctx.db, {
      storeId: ctx.actor.storeId,
      actorUserId: ctx.actor.userId,
      action: 'migration.cancelled',
      entityType: 'migration_run',
      entityId: migrationId,
      reason: cleanText(input?.reason),
      before: { status: 'staged', importBatchId: run.import_batch_id },
      after: { status: 'cancelled', importBatchId: run.import_batch_id },
      now,
    })
    return getMigration(ctx, migrationId)
  })
}
