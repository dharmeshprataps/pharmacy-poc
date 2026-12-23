/**
 * ON-02 opening catalogue, parties, opening lots and balances import.
 *
 * Flow:
 *   1. Download local CSV/XLSX templates (GET /api/imports/templates/:dataset).
 *   2. Upload one or more dataset files -> a STAGED import batch. Only the
 *      batch + source rows are persisted; no business rows are written.
 *   3. Preview is computed by dry-running the exact same application path as
 *      approval inside a rolled-back transaction (SQLite savepoint when the
 *      caller is already in one). Previews therefore show the same row-level
 *      validity/conflicts as approval and can never post stock, ledger or audit.
 *   4. Staff may map source IDs to existing internal SKU/supplier/customer IDs
 *      via PATCH mapping; rows resolve mapping -> same-batch created row ->
 *      existing SKU/code/phone. Mapped master rows are reused, never silently
 *      overwritten.
 *   5. Approval is owner-only (store.manage) and runs in ONE transaction with
 *      a required idempotency key. Every row is revalidated: all-or-nothing.
 *      Products/suppliers/customers are created through the domain services;
 *      opening lots use inventory-core createLot + appendStockMovement (type
 *      'opening', is_opening=1, source_type='import_opening', source_id=batch);
 *      opening dues are dated ledger_entries (entry_type/doc_type='opening').
 *      Applied source keys (import_applied_items) + a unique approved
 *      content-hash index + per-batch idempotency prevent duplicate posting.
 *
 * All queries are store-scoped from the session; never trust client store IDs.
 * Source IDs are case-insensitive keys. Preview IDs for not-yet-created rows
 * are null (dry-run); after approval the stored preview carries real target IDs.
 */
import * as XLSX from 'xlsx'
import type { Db } from '../db'
import { fromJson, isInTransaction, newId, pagination, sha256Hex, stableStringify, toJson, withFileTempStore, withIdempotentOperation, withImmediate } from '../db'
import type { ServiceContext } from '../context'
import { assertPermission, businessDate } from '../context'
import { AppError, badRequest, conflict, notFound, unprocessable } from '../../shared/errors'
import { isIsoDate, normalizeExpiry } from '../../shared/dates'
import { ALL_PERMISSIONS } from '../../shared/permissions'
import { roundHalfUp } from '../../shared/money'
import { writeAudit } from '../audit'
import { createProduct, type ProductInput } from './catalog'
import { createCustomer, getCustomerRow, type CustomerInput } from './customers'
import { createSupplier, getSupplierRow, type SupplierInput } from './suppliers'
import { appendStockMovement, createLot, getProduct, getProductUnits, type LotRow, type ProductRow } from './inventory-core'
import { parseDateFlexible, parseExpiryFlexible, parseMoneyToPaise, parseQty, parseTaxRateToBp } from './purchasing'

// ---------------------------------------------------------------------------
// Constants and public types
// ---------------------------------------------------------------------------

export const IMPORT_DATASETS = ['products', 'suppliers', 'customers', 'opening_lots', 'opening_balances'] as const
export type ImportDataset = (typeof IMPORT_DATASETS)[number]
export type MasterDataset = 'products' | 'suppliers' | 'customers'
export type RowOutcome = 'valid' | 'mapped' | 'duplicate' | 'unmatched' | 'error'

const MAX_FILE_BYTES = 5 * 1024 * 1024
const MAX_ROWS_PER_FILE = 2000
const MAX_ROWS_PER_BATCH = 5000
const MAX_FILES_PER_BATCH = 10
const SOURCE_ID_MAX = 80
const MISSING_SOURCE = '__missing__'

export interface RowIssue {
  code: string
  message: string
  field?: string
  details?: unknown
}

export interface TemplateColumn {
  key: string
  label: string
  required?: boolean
  example: string
  aliases?: string[]
  note: string
}

export interface TemplateDef {
  dataset: ImportDataset
  title: string
  description: string
  filenameBase: string
  columns: TemplateColumn[]
  examples: Array<Record<string, string | number>>
  notes: string[]
}

export interface ImportRowRecord {
  id: string
  batch_id: string
  store_id: string
  dataset: ImportDataset
  row_no: number
  source_file: string | null
  source_row: number | null
  source_id: string | null
  raw_json: string
  created_at: string
}

export interface ImportBatchRow {
  id: string
  store_id: string
  status: 'staged' | 'approved' | 'cancelled'
  content_hash: string
  files_json: string
  mapping_json: string
  source_label: string | null
  notes: string | null
  row_count: number
  summary_json: string | null
  result_json: string | null
  created_by: string
  created_at: string
  updated_at: string
  approved_by: string | null
  approved_at: string | null
  cancelled_by: string | null
  cancelled_at: string | null
}

export interface ImportFileInput {
  dataset: ImportDataset | string
  filename: string
  contentBase64: string
  /** ON-03 guided migration: canonical field -> source header label overrides for this file. */
  columnMap?: Record<string, string> | null
}

export interface StagedFile {
  dataset: ImportDataset
  filename: string
  format: 'csv' | 'xlsx'
  sha256: string
  sizeBytes: number
  rowCount: number
  /** Effective canonical field -> source header label actually used for this file (ON-03 provenance; auto-detected or explicit). */
  columnMap?: Record<string, string>
}

export interface ImportCounts {
  total: number
  valid: number
  mapped: number
  error: number
  duplicate: number
  unmatched: number
}

export interface DatasetCounts extends ImportCounts {}

export interface PreviewRow {
  id: string
  dataset: ImportDataset
  rowNo: number
  sourceFile: string | null
  sourceRow: number | null
  sourceId: string | null
  raw: Record<string, unknown>
  outcome: RowOutcome
  action: 'create' | 'reuse' | 'blocked'
  issues: RowIssue[]
  targetId: string | null
  targetLabel: string | null
  suggestedMapping: { dataset: MasterDataset; sourceId: string; targetId: string; targetLabel: string; matchedOn: string } | null
  resolved: Record<string, unknown> | null
}

export interface DatasetPreview {
  dataset: ImportDataset
  label: string
  rowCount: number
  ready: boolean
  counts: DatasetCounts
  rows: PreviewRow[]
}

export interface ReconciliationProduct {
  sourceId: string
  productId: string | null
  skuCode: string
  name: string
}

export interface ReconciliationSupplier {
  sourceId: string
  supplierId: string | null
  code: string
  name: string
}

export interface ReconciliationCustomer {
  sourceId: string
  customerId: string | null
  name: string
}

export interface ReconciliationLot {
  sourceId: string
  lotId: string | null
  productId: string | null
  batchNo: string
  expiryDate: string
  expiryPrecision: 'day' | 'month'
  qtyBase: number
  mrpPaise: number
  landedCostMicros: number
  totalCostPaise: number
  valuationPaise: number
  supplierId: string | null
  rack: string | null
}

export interface ReconciliationBalance {
  sourceId: string
  entryId: string | null
  partyType: 'supplier' | 'customer'
  partyId: string | null
  partyName: string | null
  amountPaise: number
  docNo: string
  docDate: string
  reference: string | null
}

export interface Reconciliation {
  products: { created: ReconciliationProduct[]; reused: ReconciliationProduct[] }
  suppliers: { created: ReconciliationSupplier[]; reused: ReconciliationSupplier[] }
  customers: { created: ReconciliationCustomer[]; reused: ReconciliationCustomer[] }
  openingLots: { count: number; qtyBase: number; totalCostPaise: number; valuationPaise: number; items: ReconciliationLot[] }
  openingBalances: {
    count: number
    supplierPayablePaise: number
    supplierAdvancePaise: number
    customerReceivablePaise: number
    customerAdvancePaise: number
    totalDebitPaise: number
    totalCreditPaise: number
    items: ReconciliationBalance[]
  }
}

export interface ImportSummary {
  totalRows: number
  validRows: number
  mappedRows: number
  blockingRows: number
  canApprove: boolean
  readyDatasets: ImportDataset[]
  blockedDatasets: ImportDataset[]
  batchIssueCount: number
}

export interface ApprovalResult {
  batchId: string
  approvedAt: string
  approvedBy: string
  counts: ImportCounts
  reconciliation: Reconciliation
  auditEventId: string
}

export interface ImportPreview {
  generatedAt: string
  batchId: string
  batchIssues: RowIssue[]
  duplicates: { approvedBatchId: string | null; approvedAt: string | null }
  datasets: Partial<Record<ImportDataset, DatasetPreview>>
  counts: ImportCounts
  summary: ImportSummary
  reconciliation: Reconciliation
  result: ApprovalResult | null
}

export interface ImportBatchView {
  id: string
  status: 'staged' | 'approved' | 'cancelled'
  contentHash: string
  files: StagedFile[]
  mapping: ResolvedMapping
  sourceLabel: string | null
  notes: string | null
  rowCount: number
  createdBy: string
  createdAt: string
  updatedAt: string
  approvedBy: string | null
  approvedAt: string | null
  cancelledBy: string | null
  cancelledAt: string | null
  duplicates: { approvedBatchId: string | null; approvedAt: string | null }
  reconciliation: Reconciliation | null
}

export interface ResolvedMapping {
  products: Record<string, string>
  suppliers: Record<string, string>
  customers: Record<string, string>
}

export interface ImportBatchResponse {
  batch: ImportBatchView
  preview: ImportPreview | null
}

export interface ImportBatchListResponse {
  items: ImportBatchView[]
  total: number
  limit: number
  offset: number
}

// ---------------------------------------------------------------------------
// Templates (canonical headers + examples + notes)
// ---------------------------------------------------------------------------

function col(key: string, label: string, example: string, required = false, aliases: string[] = [], note = ''): TemplateColumn {
  return { key, label, required, example, aliases, note }
}

export const IMPORT_TEMPLATES: Record<ImportDataset, TemplateDef> = {
  products: {
    dataset: 'products',
    title: 'Product variants (catalogue master)',
    description: 'One row per saleable variant. Source ID is your external key; SKU is the internal code. Different strengths, forms or packs must be separate rows with separate SKUs.',
    filenameBase: 'opening-import-products',
    columns: [
      col('sourceId', 'Source ID', 'P-OPEN-1', true, ['source key', 'external id', 'external key', 'source'], 'Your case-insensitive source key; Opening Lots reference it in Product Source ID.'),
      col('skuCode', 'SKU', 'OPEN-DEMO-A-10', true, ['sku code', 'product code', 'internal sku', 'code'], 'Internal SKU, 2–40 characters; unique per store.'),
      col('name', 'Name', 'Opening Demo A 10mg', true, ['product name', 'medicine name', 'item name'], 'Display name, 2–200 characters.'),
      col('brand', 'Brand', 'Demo Labs', false, ['brand name'], ''),
      col('genericName', 'Generic Name', 'Synthetic active ingredient', false, ['generic', 'generic composition'], ''),
      col('composition', 'Composition', 'Synthetic active ingredient:10 mg', false, ['composition / strength', 'ingredients'], 'Optional; separate ingredients with ";", strength after ":" (e.g. Ingredient A:10 mg; Ingredient B:5 mg).'),
      col('strength', 'Strength', '10 mg', false, ['strength / potency'], 'Visible variant distinction in lookup and billing.'),
      col('dosageForm', 'Dosage Form', 'Tablet', false, ['form', 'dose form'], ''),
      col('route', 'Route', 'Oral', false, ['route of administration'], ''),
      col('releaseType', 'Release Type', 'Immediate', false, ['release'], ''),
      col('manufacturer', 'Manufacturer', 'Demo Labs Pvt Ltd (synthetic)', false, ['mfr', 'maker'], ''),
      col('packSizeBase', 'Pack Size', '10', true, ['pack size base', 'units per pack', 'pack size (base units)'], 'Whole number of base units in one pack (e.g. strip of 10 tablets = 10).'),
      col('packLabel', 'Pack Label', 'Strip of 10 tablets', true, ['pack'], 'Human label for the pack unit.'),
      col('baseUnitLabel', 'Base Unit', 'tablet', true, ['base unit label', 'unit label'], 'Loose/base unit label (e.g. tablet, capsule, bottle).'),
      col('boxesPerCase', 'Boxes Per Case', '10', false, ['boxes per case (packs)', 'packs per box'], 'Optional; adds a box unit with factor packSize × boxesPerCase.'),
      col('barcode', 'Barcode', '8907777700011', false, ['ean', 'barcode / ean'], 'Optional; a barcode already used by another variant is flagged BARCODE_AMBIGUOUS (never silently merged).'),
      col('category', 'Category', 'Analgesic', false, ['category / group'], ''),
      col('defaultRack', 'Default Rack', 'A-10', false, ['default rack', 'rack', 'shelf'], 'Default storage location; per-lot rack may override in Opening Lots.'),
      col('splittable', 'Splittable', 'Yes', false, ['splittable (yes/no)', 'loose sale allowed'], 'Yes/No; blank = Yes. No = only whole packs may be sold (loose base units are not sellable).'),
      col('hsn', 'HSN', '30049099', true, ['hsn code'], '4, 6 or 8 digit HSN.'),
      col('gstRateBp', 'GST Rate %', '12', true, ['gst %', 'gst rate', 'tax %', 'tax rate %', 'gst'], 'Percentage (e.g. 12 or 12%) stored as basis points 1200.'),
      col('taxInclusive', 'Tax Inclusive', 'Yes', false, ['tax inclusive (yes/no)', 'mrp inclusive'], 'Yes/No; blank = Yes (Indian retail MRP default).'),
      col('schedule', 'Schedule', 'otc', true, ['drug schedule', 'schedule class'], 'otc | h | h1 | x | ndps | unverified. Use unverified until a pharmacist verifies.'),
      col('prescriptionRequired', 'Prescription Required', 'No', false, ['rx required', 'rx'], 'Yes/No; blank = inferred (true for every schedule except otc).'),
      col('classificationVerified', 'Classification Verified', 'Yes', false, ['verified', 'classification verified (yes/no)'], 'Yes only with a Classification Source; unverified rows stay flagged for review.'),
      col('classificationSource', 'Classification Source', 'synthetic opening fixture', false, ['classification source', 'source of classification'], 'Required when Classification Verified = Yes. Synthetic fixtures only.'),
      col('storageClass', 'Storage Class', 'room', false, ['storage', 'storage conditions'], 'e.g. room, cold, controlled.'),
      col('aliases', 'Aliases', 'Opening Alt A|Open A 10', false, ['alias', 'search aliases'], 'Optional alternative names, separated by "|".'),
    ],
    examples: [
      {
        sourceId: 'P-OPEN-1', skuCode: 'OPEN-DEMO-A-10', name: 'Opening Demo A 10mg', brand: 'Demo Labs', genericName: 'Synthetic active ingredient',
        composition: 'Synthetic active ingredient:10 mg', strength: '10 mg', dosageForm: 'Tablet', route: 'Oral', releaseType: 'Immediate',
        manufacturer: 'Demo Labs Pvt Ltd (synthetic)', packSizeBase: 10, packLabel: 'Strip of 10 tablets', baseUnitLabel: 'tablet', boxesPerCase: 10,
        barcode: '8907777700011', category: 'Analgesic', defaultRack: 'A-10', splittable: 'Yes', hsn: '30049099', gstRateBp: '12', taxInclusive: 'Yes',
        schedule: 'otc', prescriptionRequired: 'No', classificationVerified: 'Yes', classificationSource: 'synthetic opening fixture', storageClass: 'room',
        aliases: 'Opening Alt A|Open A 10',
      },
      {
        sourceId: 'P-OPEN-2', skuCode: 'OPEN-DEMO-B-20', name: 'Opening Demo B 20mg', brand: 'Demo Labs', genericName: 'Synthetic active ingredient',
        composition: 'Synthetic active ingredient:20 mg', strength: '20 mg', dosageForm: 'Tablet', route: 'Oral', releaseType: 'Immediate',
        manufacturer: 'Demo Labs Pvt Ltd (synthetic)', packSizeBase: 20, packLabel: 'Strip of 20 tablets', baseUnitLabel: 'tablet', boxesPerCase: 5,
        barcode: '8907777700028', category: 'Analgesic', defaultRack: 'A-11', splittable: 'Yes', hsn: '30049099', gstRateBp: '12', taxInclusive: 'Yes',
        schedule: 'otc', prescriptionRequired: 'No', classificationVerified: 'Yes', classificationSource: 'synthetic opening fixture', storageClass: 'room',
        aliases: 'Opening Alt B',
      },
    ],
    notes: [
      'Different strengths or pack sizes must be separate rows with separate SKUs — variants are never merged.',
      'To reuse an existing product (already in the catalogue), map its Source ID to the product on the preview screen instead of creating a duplicate SKU.',
      'The initial classification rule is effective from the store business date; later changes use the catalogue effective-dated rule editor.',
    ],
  },
  suppliers: {
    dataset: 'suppliers',
    title: 'Suppliers and terms',
    description: 'One row per supplier. Source ID is stored as the supplier code (2–30 letters/digits/._-) and is referenced by Opening Lots / Opening Balances.',
    filenameBase: 'opening-import-suppliers',
    columns: [
      col('sourceId', 'Source ID', 'SUP-OPEN-1', true, ['supplier code', 'code', 'external id', 'source key'], 'Supplier code, case-insensitive, 2–30 letters/digits/._-; unique per store.'),
      col('name', 'Name', 'Opening Demo Distributors', true, ['supplier name'], '2–160 characters.'),
      col('gstin', 'GSTIN', '27AAACX1234E1Z5', false, ['gst no', 'gst number'], 'Optional valid 15-character GSTIN; state prefix must match State Code when both present.'),
      col('drugLicenceNo', 'Drug Licence No', 'MH-SYN-2026-200', false, ['licence no', 'drug licence number'], ''),
      col('drugLicenceExpiry', 'Drug Licence Expiry', '2028-12-31', false, ['licence expiry', 'drug licence expiry date'], 'YYYY-MM-DD or DD/MM/YYYY.'),
      col('contactPerson', 'Contact Person', 'Opening Contact', false, ['contact'], ''),
      col('phone', 'Phone', '9000000500', false, ['mobile', 'telephone'], ''),
      col('email', 'Email', 'opening@example.invalid', false, ['email address'], ''),
      col('address', 'Address', '1 Synthetic Estate', false, ['street address'], ''),
      col('city', 'City', 'Pune', false, [], ''),
      col('state', 'State', 'Maharashtra', false, ['state name'], ''),
      col('stateCode', 'State Code', '27', false, ['state code (2 digits)', 'gst state code'], 'Two-digit GST state code.'),
      col('paymentTermsDays', 'Payment Terms Days', '30', false, ['payment terms', 'credit days'], 'Whole days 0–365; blank = 0.'),
      col('creditLimitPaise', 'Credit Limit', '250000.00', false, ['credit limit (rs)', 'credit limit rs', 'credit limit paise'], 'Rupees, non-negative; blank = 0.'),
      col('leadTimeDays', 'Lead Time Days', '3', false, ['lead time', 'lead time (days)'], 'Whole days 0–365; blank = 0.'),
      col('returnWindowDays', 'Return Window Days', '45', false, ['return window', 'expiry return days'], 'Whole days 0–365; blank = 30.'),
      col('returnTermsVerified', 'Return Terms Verified', 'Yes', false, ['return terms verified (yes/no)', 'return terms agreed'], 'Yes/No; blank = No. Unverified terms never produce an assumed return deadline.'),
      col('notes', 'Notes', 'Synthetic opening supplier', false, ['note'], ''),
    ],
    examples: [
      {
        sourceId: 'SUP-OPEN-1', name: 'Opening Demo Distributors', gstin: '27AAACX1234E1Z5', drugLicenceNo: 'MH-SYN-2026-200', drugLicenceExpiry: '2028-12-31',
        contactPerson: 'Opening Contact', phone: '9000000500', email: 'opening@example.invalid', address: '1 Synthetic Estate', city: 'Pune', state: 'Maharashtra',
        stateCode: '27', paymentTermsDays: '30', creditLimitPaise: '250000.00', leadTimeDays: '3', returnWindowDays: '45', returnTermsVerified: 'Yes', notes: 'Synthetic opening supplier',
      },
    ],
    notes: [
      'All supplier data is synthetic. GSTIN, licence and payment/return terms are validated with the same rules as the supplier master screen.',
      'Archived/existing suppliers are not modified: map a supplier Source ID to an existing supplier in the preview mapping step to reference it.',
    ],
  },
  customers: {
    dataset: 'customers',
    title: 'Customers / parties',
    description: 'One row per customer (party) for opening receivables or advances. Source ID is your external key, referenced by Opening Balances.',
    filenameBase: 'opening-import-customers',
    columns: [
      col('sourceId', 'Source ID', 'CUST-OPEN-1', true, ['customer code', 'party source id', 'external id', 'source key'], 'Your case-insensitive customer key; referenced by Opening Balances Party Source ID.'),
      col('name', 'Name', 'Opening Demo Customer', true, ['customer name', 'party name'], '1–120 characters.'),
      col('phone', 'Phone', '9000000600', false, ['mobile'], '6–20 chars; digits, spaces, +, -, parentheses.'),
      col('gstin', 'GSTIN', '', false, ['gst no', 'gst number'], 'Optional valid 15-character GSTIN.'),
      col('customerType', 'Customer Type', 'individual', false, ['type', 'party type'], 'individual | business; blank = individual.'),
      col('stateCode', 'State Code', '27', false, ['state code (2 digits)', 'gst state code'], 'Two-digit GST state code.'),
      col('address', 'Address', '2 Synthetic Lane', false, ['street address'], ''),
      col('creditLimitPaise', 'Credit Limit', '5000.00', false, ['credit limit (rs)', 'credit limit rs', 'credit limit paise'], 'Rupees, non-negative; blank = 0.'),
      col('consentReminders', 'Consent Reminders', 'No', false, ['consent', 'consent for reminders'], 'Yes/No; blank = No.'),
      col('notes', 'Notes', 'Synthetic opening customer', false, ['note'], ''),
    ],
    examples: [
      { sourceId: 'CUST-OPEN-1', name: 'Opening Demo Customer', phone: '9000000600', gstin: '', customerType: 'individual', stateCode: '27', address: '2 Synthetic Lane', creditLimitPaise: '5000.00', consentReminders: 'No', notes: 'Synthetic opening customer' },
      { sourceId: 'CUST-OPEN-2', name: 'Opening Demo Clinic', phone: '9000000601', gstin: '27AAACX1234E1Z6', customerType: 'business', stateCode: '27', address: '3 Synthetic Plaza', creditLimitPaise: '25000.00', consentReminders: 'No', notes: 'Synthetic opening clinic' },
    ],
    notes: [
      'A duplicate phone or GSTIN against an existing customer is flagged as a duplicate; map its Source ID to the existing customer instead of creating a second profile.',
      'No medical history belongs in this file — only minimal party/contact details and credit limit.',
    ],
  },
  opening_lots: {
    dataset: 'opening_lots',
    title: 'Opening lots and stock quantities',
    description: 'One row per opening lot. Quantities are whole purchase units; the ledger receives integer base units through the product pack hierarchy.',
    filenameBase: 'opening-import-lots',
    columns: [
      col('lotSourceId', 'Lot Source ID', 'LOT-OPEN-1', true, ['lot source id', 'lot id', 'source id', 'source key'], 'Unique case-insensitive key for this opening lot row; prevents the same lot posting twice.'),
      col('productSourceId', 'Product Source ID', 'P-OPEN-1', true, ['product source id', 'product source', 'product ref', 'product sku', 'product'], 'A Product Source ID created in this batch, a mapped source ID, or an existing SKU.'),
      col('batchNo', 'Batch', 'OPEN-A-1', true, ['batch no', 'batch number', 'batch no.'], 'Manufacturer batch number; required.'),
      col('expiry', 'Expiry', '30/06/2027', true, ['expiry date', 'exp', 'exp date', 'use by'], 'DD/MM/YYYY, YYYY-MM-DD, or MM/YYYY (month end, expiry precision = month). A real malformed date is rejected; expiry before the business date is rejected.'),
      col('qtyUnits', 'Qty Units', '12', true, ['qty units', 'qty', 'quantity', 'units'], 'Positive whole number of purchase units (not base units).'),
      col('unitCode', 'Unit', 'pack', false, ['unit code', 'pack unit', 'purchase unit'], 'Unit code from the product pack hierarchy (e.g. pack, box, tablet). Required when the product has more than one purchasable unit; blank is AMBIGUOUS_PACK in that case.'),
      col('mrpPaise', 'MRP', '80.00', true, ['mrp rs', 'mrp (rs)', 'mrp paise', 'pack mrp'], 'Rupees per product pack (not per loose unit); non-negative.'),
      col('totalCostPaise', 'Total Cost', '600.00', true, ['total cost (rs)', 'total cost rs', 'landed cost', 'cost'], 'Rupees total landed cost for the whole received quantity (all base units in this lot). Landed cost per base unit is derived in integer micro-paise.'),
      col('rack', 'Rack', 'A-10', false, ['rack location', 'shelf', 'bin'], 'Optional lot-level rack override; blank inherits the product Default Rack.'),
      col('supplierSourceId', 'Supplier Source ID', 'SUP-OPEN-1', false, ['supplier source id', 'supplier source', 'supplier', 'supplier code'], 'Optional supplier code/source ID for the lot source. If given it must resolve (same batch, mapped, or existing supplier code).'),
    ],
    examples: [
      { lotSourceId: 'LOT-OPEN-1', productSourceId: 'P-OPEN-1', batchNo: 'OPEN-A-1', expiry: '30/06/2027', qtyUnits: '12', unitCode: 'pack', mrpPaise: '80.00', totalCostPaise: '600.00', rack: 'A-10', supplierSourceId: 'SUP-OPEN-1' },
      { lotSourceId: 'LOT-OPEN-2', productSourceId: 'P-OPEN-1', batchNo: 'OPEN-A-2', expiry: '10/2027', qtyUnits: '5', unitCode: 'pack', mrpPaise: '82.00', totalCostPaise: '275.00', rack: 'A-10', supplierSourceId: 'SUP-OPEN-1' },
      { lotSourceId: 'LOT-OPEN-3', productSourceId: 'P-OPEN-2', batchNo: 'OPEN-B-1', expiry: '31/08/2027', qtyUnits: '6', unitCode: 'pack', mrpPaise: '120.00', totalCostPaise: '420.00', rack: 'A-11', supplierSourceId: 'SUP-OPEN-1' },
      { lotSourceId: 'LOT-OPEN-4', productSourceId: 'P-OPEN-2', batchNo: 'OPEN-B-2', expiry: '30/09/2027', qtyUnits: '1', unitCode: 'box', mrpPaise: '120.00', totalCostPaise: '1000.00', rack: 'A-11', supplierSourceId: 'SUP-OPEN-1' },
    ],
    notes: [
      '12 strips × 10 tablets = 120 base units posted as a traceable opening movement (type opening, is_opening=1).',
      'A product with more than one purchasable unit (e.g. tablet + pack + box) needs an explicit Unit; blank is shown as AMBIGUOUS_PACK rather than guessed.',
      'Unknown or expired stock is never silently accepted: unknown product = UNMATCHED_PRODUCT, unknown supplier = UNKNOWN_SUPPLIER, malformed/expired expiry = INVALID_EXPIRY / EXPIRY_IN_PAST.',
    ],
  },
  opening_balances: {
    dataset: 'opening_balances',
    title: 'Opening balances / dues',
    description: 'One row per opening party balance. Posts a dated append-only ledger reference (entry_type/doc_type opening) — no stock movement and no cash movement.',
    filenameBase: 'opening-import-balances',
    columns: [
      col('sourceId', 'Source ID', 'BAL-OPEN-1', true, ['balance source id', 'balance id', 'source key'], 'Unique case-insensitive key for this balance row; prevents it posting twice.'),
      col('partyType', 'Party Type', 'supplier', true, ['party kind', 'type'], 'supplier | customer.'),
      col('partySourceId', 'Party Source ID', 'SUP-OPEN-1', true, ['party source', 'party', 'supplier source id', 'customer source id'], 'Supplier/customer Source ID from this batch, a mapped source ID, or an existing supplier code / customer id or phone.'),
      col('balancePaise', 'Opening Balance', '12500.00', true, ['opening balance (rs)', 'balance', 'balance rs', 'amount'], 'Rupees, non-zero, signed. Positive = customer owes the store (receivable) / store owes the supplier (payable). Negative = customer advance / supplier advance in the store\'s favour.'),
      col('asOfDate', 'As Of Date', '2026-12-22', false, ['as of', 'date', 'opening date', 'balance date'], 'YYYY-MM-DD or DD/MM/YYYY; blank = store business date. Cannot be after the business date; used as the ledger doc_date.'),
      col('reference', 'Reference', 'OPEN-2026-SUP-01', false, ['ref', 'doc no', 'bill no', 'statement ref'], 'Optional statement/reference; stored as ledger doc_no. Duplicate opening references for the same party are rejected.'),
      col('notes', 'Notes', 'Opening payable per synthetic supplier statement', false, ['note', 'description'], 'Optional description recorded on the ledger entry.'),
    ],
    examples: [
      { sourceId: 'BAL-OPEN-1', partyType: 'supplier', partySourceId: 'SUP-OPEN-1', balancePaise: '12500.00', asOfDate: '2026-12-22', reference: 'OPEN-2026-SUP-01', notes: 'Opening payable per synthetic supplier statement' },
      { sourceId: 'BAL-OPEN-2', partyType: 'customer', partySourceId: 'CUST-OPEN-1', balancePaise: '2400.00', asOfDate: '2026-12-22', reference: 'OPEN-2026-CUST-01', notes: 'Opening receivable per synthetic customer ledger' },
    ],
    notes: [
      'Opening balances never create a payment, cash movement or allocation: they are dated opening ledger references only.',
      'Positive customer balance increases customer outstanding (receivable); positive supplier balance increases supplier payable. Negative values record advances.',
      'As-of dates after the current store business date are rejected (FUTURE_DATE); change the business date deliberately before importing later-dated openings.',
    ],
  },
}

export const IMPORT_DATASET_LABELS: Record<ImportDataset, string> = {
  products: 'Products',
  suppliers: 'Suppliers',
  customers: 'Customers',
  opening_lots: 'Opening lots',
  opening_balances: 'Opening balances',
}

export function isImportDataset(value: unknown): value is ImportDataset {
  return typeof value === 'string' && (IMPORT_DATASETS as readonly string[]).includes(value)
}

function templateRows(dataset: ImportDataset): Array<Record<string, string | number>> {
  return IMPORT_TEMPLATES[dataset].examples
}

/** Generate the CSV template (header + synthetic example rows) downloaded by the UI. */
export function renderImportTemplateCsv(dataset: ImportDataset): string {
  const def = IMPORT_TEMPLATES[dataset]
  const escape = (value: unknown): string => {
    const s = String(value ?? '')
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
  }
  const lines = [def.columns.map((c) => escape(c.label)).join(',')]
  for (const example of templateRows(dataset)) {
    lines.push(def.columns.map((c) => escape(example[c.key] ?? '')).join(','))
  }
  return `${lines.join('\r\n')}\r\n`
}

/** Generate the XLSX template (data sheet + instructions sheet). */
export function renderImportTemplateXlsx(dataset: ImportDataset): Buffer {
  const def = IMPORT_TEMPLATES[dataset]
  const wb = XLSX.utils.book_new()
  const data: unknown[][] = [def.columns.map((c) => c.label)]
  for (const example of templateRows(dataset)) data.push(def.columns.map((c) => example[c.key] ?? ''))
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(data), 'Data')
  const guide: unknown[][] = [
    ['Opening import template — ' + def.title],
    [def.description],
    [],
    ['Column', 'Required', 'Example', 'Notes'],
    ...def.columns.map((c) => [c.label, c.required ? 'Yes' : 'No', c.example, c.note]),
    [],
    ['Template notes'],
    ...def.notes.map((n) => [n]),
  ]
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(guide), 'Instructions')
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer
}

export function listImportTemplates(): { items: Array<Omit<TemplateDef, 'examples'> & { exampleRows: Array<Record<string, string | number>>; requiredColumns: string[] }> } {
  return {
    items: IMPORT_DATASETS.map((dataset) => {
      const def = IMPORT_TEMPLATES[dataset]
      return { ...def, exampleRows: def.examples, requiredColumns: def.columns.filter((c) => c.required).map((c) => c.key) }
    }),
  }
}


// ---------------------------------------------------------------------------
// Header detection and local CSV/XLSX reading
// ---------------------------------------------------------------------------

/** Lowercase and strip punctuation/spaces so "GST Rate %" == "gst rate". */
export function normalizeImportHeader(value: string): string {
  return String(value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '')
}

function headerLookupFor(dataset: ImportDataset): Map<string, string> {
  const map = new Map<string, string>()
  for (const column of IMPORT_TEMPLATES[dataset].columns) {
    for (const label of [column.label, ...(column.aliases ?? [])]) {
      const norm = normalizeImportHeader(label)
      if (norm && !map.has(norm)) map.set(norm, column.key)
    }
  }
  return map
}

export function normalizeSourceId(value: string | null | undefined): string {
  return String(value ?? '').trim().toLowerCase()
}

const SOURCE_KEY_BY_DATASET: Record<ImportDataset, string> = {
  products: 'sourceId',
  suppliers: 'sourceId',
  customers: 'sourceId',
  opening_lots: 'lotSourceId',
  opening_balances: 'sourceId',
}

function decodeBase64Strict(value: unknown): Buffer {
  if (typeof value !== 'string' || value.trim() === '') throw unprocessable('MALFORMED_IMPORT_FILE', 'contentBase64 is required for every uploaded file')
  const compact = value.replace(/\s+/g, '')
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(compact)) throw unprocessable('MALFORMED_IMPORT_FILE', 'The uploaded file content is not valid base64')
  const bytes = Buffer.from(compact, 'base64')
  if (bytes.length === 0) throw unprocessable('MALFORMED_IMPORT_FILE', 'The selected file is empty')
  return bytes
}

interface ParsedFile {
  format: 'csv' | 'xlsx'
  sha256: string
  sizeBytes: number
  headerRow: number
  headers: Record<string, string>
  rows: Array<{ sourceRow: number; sourceId: string | null; raw: Record<string, unknown> }>
}

/**
 * Read one CSV/XLSX template file. Header labels are matched case/punctuation
 * insensitively against the dataset template. Rows keep source row numbers and
 * canonical-keyed raw values so preview evidence is traceable to the file.
 */
interface ReadSheetResult {
  format: 'csv' | 'xlsx'
  rows: unknown[][]
}

/**
 * Read the first sheet of a local CSV/XLSX file (size/extension/magic checks
 * included). Shared by the ON-02 parser and the ON-03 migration file
 * inspection so legacy ERP exports are validated exactly like templates.
 */
export function readImportSheetRows(filename: string, bytes: Buffer, dataset?: ImportDataset): ReadSheetResult {
  const lower = String(filename ?? '').toLowerCase()
  const format: 'csv' | 'xlsx' = lower.endsWith('.xlsx') || lower.endsWith('.xls') ? 'xlsx' : lower.endsWith('.csv') || lower.endsWith('.txt') ? 'csv' : (() => {
    throw unprocessable('UNSUPPORTED_IMPORT_FORMAT', 'Only CSV and XLSX/.XLS template files are supported for opening import', { filename })
  })()
  if (bytes.length === 0) throw unprocessable('MALFORMED_IMPORT_FILE', 'The selected file is empty', { filename, dataset })
  if (bytes.length > MAX_FILE_BYTES) throw unprocessable('IMPORT_TOO_LARGE', 'Import files are limited to 5 MB each; split the file before importing', { filename, dataset, maxBytes: MAX_FILE_BYTES })
  if (format === 'xlsx') {
    // Reject renamed text/CSV bytes as corrupt XLSX instead of letting the
    // spreadsheet reader silently parse them as a single text column.
    const zipMagic = bytes[0] === 0x50 && bytes[1] === 0x4b
    const oleMagic = bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0
    if (!zipMagic && !oleMagic) {
      throw unprocessable('MALFORMED_IMPORT_FILE', 'The file is not a valid XLSX/XLS workbook. Download the template again or export as CSV.', { filename, dataset })
    }
  }
  let rows: unknown[][]
  try {
    if (format === 'csv') {
      let text = bytes.toString('utf8')
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
      if (text.trim() === '') throw new Error('empty CSV')
      const workbook = XLSX.read(text, { type: 'string', raw: true, dense: false })
      const sheetName = workbook.SheetNames[0]
      const sheet = sheetName ? workbook.Sheets[sheetName] : undefined
      if (!sheet) throw new Error('no sheet')
      rows = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, raw: true, defval: '', blankrows: true })
    } else {
      const workbook = XLSX.read(bytes, { type: 'buffer', raw: true })
      const sheetName = workbook.SheetNames[0]
      const sheet = sheetName ? workbook.Sheets[sheetName] : undefined
      if (!sheet) throw new Error('no sheet')
      rows = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, raw: true, defval: '', blankrows: true })
    }
  } catch (error) {
    throw unprocessable('MALFORMED_IMPORT_FILE', 'The file could not be read as CSV/XLSX. Check that it is a valid, uncorrupted template file and try again.', {
      filename,
      dataset,
      reason: String((error as Error)?.message ?? error).slice(0, 200),
    })
  }
  if (rows.length === 0) throw unprocessable('MALFORMED_IMPORT_FILE', 'The selected file has no rows', { filename, dataset })

  return { format, rows }
}

export function inspectImportFile(filename: string, bytes: Buffer): { format: 'csv' | 'xlsx'; headerRow: number; headers: string[]; dataRowCount: number } {
  const { format, rows } = readImportSheetRows(filename, bytes)
  let headerRowIndex = -1
  let headers: string[] = []
  for (let i = 0; i < Math.min(rows.length, 15); i++) {
    const cells = (rows[i] ?? []).map((cell) => String(cell ?? '').trim()).filter((cell) => cell !== '')
    if (cells.length > 0) {
      headerRowIndex = i
      headers = cells
      break
    }
  }
  if (headerRowIndex < 0) throw unprocessable('MALFORMED_IMPORT_FILE', 'The selected file has no recognizable header row', { filename })
  let dataRowCount = 0
  for (let i = headerRowIndex + 1; i < rows.length; i++) {
    if ((rows[i] ?? []).some((cell) => cell !== undefined && cell !== null && String(cell).trim() !== '')) dataRowCount += 1
  }
  if (dataRowCount > MAX_ROWS_PER_FILE) throw unprocessable('IMPORT_TOO_MANY_ROWS', `Import files are limited to ${MAX_ROWS_PER_FILE} data rows each`, { filename, rows: dataRowCount })
  return { format, headerRow: headerRowIndex + 1, headers, dataRowCount }
}

export function parseImportFile(dataset: ImportDataset, filename: string, bytes: Buffer, columnMap?: Record<string, string> | null): ParsedFile {
  const { format, rows } = readImportSheetRows(filename, bytes, dataset)
  const lookup = headerLookupFor(dataset)
  const def = IMPORT_TEMPLATES[dataset]
  // ON-03 legacy ERP exports: an explicit canonical field -> source header
  // mapping overrides the default aliases. Keys must be known canonical fields
  // for this dataset; the original ON-02 auto-detection still works when no
  // columnMap is supplied.
  const explicitEntries: Array<{ field: string; sourceLabel: string; normalized: string }> = []
  if (columnMap) {
    const knownKeys = new Set(def.columns.map((c) => c.key))
    const seenSourceHeaders = new Map<string, string>()
    for (const [key, rawLabel] of Object.entries(columnMap)) {
      if (!knownKeys.has(key)) throw badRequest('INVALID_COLUMN_MAPPING', `Unknown ${dataset} field "${key}" in column mapping`, { dataset, field: key, reason: 'UNKNOWN_FIELD' })
      const sourceLabel = String(rawLabel ?? '').trim()
      const normalized = normalizeImportHeader(sourceLabel)
      if (!sourceLabel || !normalized) throw badRequest('INVALID_COLUMN_MAPPING', `Column mapping for ${dataset}.${key} needs a source header label`, { dataset, field: key, reason: 'EMPTY_SOURCE_LABEL' })
      const previous = seenSourceHeaders.get(normalized)
      if (previous) {
        throw badRequest('INVALID_COLUMN_MAPPING', `Column mapping for ${dataset} maps both "${previous}" and "${key}" to the same source header "${sourceLabel}"; each canonical field needs its own source column`, {
          dataset,
          fields: [previous, key],
          sourceLabel,
          reason: 'DUPLICATE_SOURCE_HEADER',
        })
      }
      seenSourceHeaders.set(normalized, key)
      explicitEntries.push({ field: key, sourceLabel, normalized })
    }
    for (const entry of explicitEntries) lookup.set(entry.normalized, entry.field)
  }
  let headerRowIndex = -1
  let headers: Record<string, string> = {}
  let columnIndex: Record<string, number> = {}
  let detectedRawHeaders: string[] = []
  let firstNonEmptyRowIndex = -1
  let firstNonEmptyRawHeaders: string[] = []
  for (let i = 0; i < Math.min(rows.length, 15); i++) {
    const row = rows[i] ?? []
    const found: Record<string, string> = {}
    const indexes: Record<string, number> = {}
    row.forEach((cell, index) => {
      if (cell === undefined || cell === null || String(cell).trim() === '') return
      const key = lookup.get(normalizeImportHeader(String(cell)))
      if (key && indexes[key] === undefined) {
        indexes[key] = index
        found[key] = String(cell).trim()
      }
    })
    const rawCells = row.map((cell) => String(cell ?? '').trim()).filter((cell) => cell !== '')
    if (firstNonEmptyRowIndex < 0 && rawCells.length > 0) {
      firstNonEmptyRowIndex = i
      firstNonEmptyRawHeaders = rawCells
    }
    if (Object.keys(found).length > 0) {
      headerRowIndex = i
      headers = found
      columnIndex = indexes
      detectedRawHeaders = rawCells
      break
    }
  }
  // An explicit mapping whose labels do not exist in the file must fail as a
  // mapping error (even for optional fields), not silently ignore the field. If
  // no canonical header matched at all, fall back to the first non-empty row so
  // we can report the mapped-header-not-found reason with the real headers.
  if (headerRowIndex < 0 && explicitEntries.length > 0 && firstNonEmptyRowIndex >= 0) {
    headerRowIndex = firstNonEmptyRowIndex
    detectedRawHeaders = firstNonEmptyRawHeaders
  }
  if (headerRowIndex >= 0 && explicitEntries.length > 0) {
    const headerRow = rows[headerRowIndex] ?? []
    const rawHeaderCounts = new Map<string, number>()
    const rawHeaderIndex = new Map<string, { index: number; text: string }>()
    headerRow.forEach((cell, index) => {
      if (cell === undefined || cell === null || String(cell).trim() === '') return
      const text = String(cell).trim()
      const norm = normalizeImportHeader(text)
      if (!norm) return
      rawHeaderCounts.set(norm, (rawHeaderCounts.get(norm) ?? 0) + 1)
      if (!rawHeaderIndex.has(norm)) rawHeaderIndex.set(norm, { index, text })
    })
    for (const entry of explicitEntries) {
      const matches = rawHeaderCounts.get(entry.normalized) ?? 0
      if (matches === 0) {
        throw badRequest('INVALID_COLUMN_MAPPING', `Column mapping for ${dataset}.${entry.field} points to source header "${entry.sourceLabel}", which is not present in the file header row`, {
          dataset,
          field: entry.field,
          sourceLabel: entry.sourceLabel,
          reason: 'MAPPED_HEADER_NOT_FOUND',
          detectedRawHeaders,
          hint: 'Inspect the source headers and map the field to one of the detected columns.',
        })
      }
      if (matches > 1) {
        throw badRequest('INVALID_COLUMN_MAPPING', `Column mapping for ${dataset}.${entry.field} points to source header "${entry.sourceLabel}", which appears ${matches} times in the file header row; deduplicate the source column or choose another header`, {
          dataset,
          field: entry.field,
          sourceLabel: entry.sourceLabel,
          reason: 'MAPPED_HEADER_AMBIGUOUS',
          matches,
          detectedRawHeaders,
        })
      }
      // An explicit remap wins over a default alias: e.g. mapping name ← "Alt Name"
      // must not be shadowed by the canonical "Name" header appearing earlier.
      const explicitHeader = rawHeaderIndex.get(entry.normalized)
      if (explicitHeader) {
        columnIndex[entry.field] = explicitHeader.index
        headers[entry.field] = explicitHeader.text
      }
    }
  }
  const required = def.columns.filter((c) => c.required)
  const missing = required.filter((c) => columnIndex[c.key] === undefined)
  if (headerRowIndex < 0 || missing.length > 0) {
    throw unprocessable('IMPORT_HEADERS_UNRECOGNIZED', `The ${def.title} file is missing required columns: ${missing.map((c) => c.label).join(', ') || 'no recognizable header row'}`, {
      dataset,
      filename,
      missingColumns: missing.map((c) => c.label),
      missingFields: missing.map((c) => c.key),
      requiredColumns: required.map((c) => c.label),
      detectedColumns: Object.values(headers),
      detectedRawHeaders,
      hint: 'Map the legacy source columns to canonical fields (ERP migration wizard) or keep the Opening import template column headings (extra columns are ignored).',
    })
  }

  const out: ParsedFile['rows'] = []
  const sourceKey = SOURCE_KEY_BY_DATASET[dataset]
  for (let i = headerRowIndex + 1; i < rows.length; i++) {
    const row = rows[i] ?? []
    const raw: Record<string, unknown> = {}
    let hasAny = false
    for (const column of def.columns) {
      const idx = columnIndex[column.key]
      if (idx === undefined) continue
      let value: unknown = row[idx]
      if (value === undefined || value === null) value = ''
      if (typeof value === 'string') value = value.trim()
      raw[column.key] = value
      if (value !== '' && value !== null && value !== undefined) hasAny = true
    }
    if (!hasAny) continue
    out.push({ sourceRow: i + 1, sourceId: textValue(raw, sourceKey), raw })
  }
  if (out.length > MAX_ROWS_PER_FILE) throw unprocessable('IMPORT_TOO_MANY_ROWS', `Import files are limited to ${MAX_ROWS_PER_FILE} data rows each`, { dataset, filename, rows: out.length })
  if (out.length === 0) throw unprocessable('IMPORT_NO_ROWS', 'No data rows were found below the header row; remove blank rows or download a fresh template', { dataset, filename, headerRow: headerRowIndex + 1 })
  return { format, sha256: sha256Hex(bytes), sizeBytes: bytes.length, headerRow: headerRowIndex + 1, headers, rows: out }
}

// ---------------------------------------------------------------------------
// Cell parsing helpers
// ---------------------------------------------------------------------------

function textValue(raw: Record<string, unknown>, key: string): string | null {
  const value = raw[key]
  if (value === undefined || value === null) return null
  const s = String(value).trim()
  return s === '' ? null : s
}

function addIssue(issues: RowIssue[], code: string, message: string, field?: string, details?: unknown): void {
  issues.push({ code, message, ...(field ? { field } : {}), ...(details === undefined ? {} : { details }) })
}

function parseBoolCell(value: unknown, fallback: boolean): { value: boolean; invalid: boolean } {
  if (value === undefined || value === null || String(value).trim() === '') return { value: fallback, invalid: false }
  if (typeof value === 'boolean') return { value, invalid: false }
  const s = String(value).trim().toLowerCase()
  if (['yes', 'y', 'true', '1'].includes(s)) return { value: true, invalid: false }
  if (['no', 'n', 'false', '0'].includes(s)) return { value: false, invalid: false }
  return { value: fallback, invalid: true }
}

function normalizePhoneDigits(value: string | null | undefined): string | null {
  if (!value) return null
  const digits = String(value).replace(/\D/g, '')
  if (!digits) return null
  return digits.length > 10 ? digits.slice(-10) : digits
}

// ---------------------------------------------------------------------------
// Row -> domain input builders (static validation; domain services do the rest)
// ---------------------------------------------------------------------------

function buildProductInput(raw: Record<string, unknown>, batchId: string, sourceIdRaw: string, ctx: ServiceContext): { input?: ProductInput; issues: RowIssue[] } {
  const issues: RowIssue[] = []
  const requiredText = (key: string, label: string): string => {
    const value = textValue(raw, key)
    if (!value) addIssue(issues, 'MISSING_FIELD', `${label} is required`, key)
    return value ?? ''
  }
  const skuCode = requiredText('skuCode', 'SKU')
  const name = requiredText('name', 'Name')
  const packSizeRaw = requiredText('packSizeBase', 'Pack Size')
  const packLabel = requiredText('packLabel', 'Pack Label')
  const baseUnitLabel = requiredText('baseUnitLabel', 'Base Unit')
  const hsn = requiredText('hsn', 'HSN')
  const gstRaw = requiredText('gstRateBp', 'GST Rate %')
  const scheduleRaw = textValue(raw, 'schedule')
  if (!scheduleRaw) addIssue(issues, 'MISSING_FIELD', 'Schedule is required (otc | h | h1 | x | ndps | unverified)', 'schedule')
  const schedule = (scheduleRaw ?? 'unverified').toLowerCase()
  if (scheduleRaw && !['otc', 'h', 'h1', 'x', 'ndps', 'unverified'].includes(schedule)) {
    addIssue(issues, 'INVALID_SCHEDULE', 'Schedule must be one of: otc, h, h1, x, ndps, unverified', 'schedule')
  }
  const packSizeBase = packSizeRaw ? parseQty(packSizeRaw) : null
  if (packSizeRaw && (packSizeBase === null || packSizeBase < 1 || packSizeBase > 100000)) addIssue(issues, 'INVALID_PACK', 'Pack Size must be a positive whole number of base units (1–100000)', 'packSizeBase')
  let boxesPerCase: number | null = null
  const boxesRaw = textValue(raw, 'boxesPerCase')
  if (boxesRaw) {
    boxesPerCase = parseQty(boxesRaw)
    if (boxesPerCase === null || boxesPerCase < 1 || boxesPerCase > 1000) addIssue(issues, 'INVALID_BOXES_PER_CASE', 'Boxes Per Case must be a positive whole number (1–1000) or blank', 'boxesPerCase')
  }
  const gstRateBp = gstRaw ? parseTaxRateToBp(gstRaw) : null
  if (gstRaw && (gstRateBp === null || gstRateBp < 0 || gstRateBp > 10000)) addIssue(issues, 'INVALID_GST_RATE', 'GST Rate % must be a percentage between 0 and 100 (e.g. 12 or 12%)', 'gstRateBp')

  const boolField = (key: string, label: string, fallback: boolean): boolean => {
    const parsed = parseBoolCell(raw[key], fallback)
    if (parsed.invalid) addIssue(issues, 'INVALID_BOOLEAN', `${label} must be Yes or No (or true/false)`, key)
    return parsed.value
  }
  const splittable = boolField('splittable', 'Splittable', true)
  const taxInclusive = boolField('taxInclusive', 'Tax Inclusive', true)
  const classificationVerified = boolField('classificationVerified', 'Classification Verified', false)
  const rxRaw = textValue(raw, 'prescriptionRequired')
  let prescriptionRequired: boolean | undefined
  if (rxRaw !== null) prescriptionRequired = boolField('prescriptionRequired', 'Prescription Required', schedule !== 'otc')

  const compositionText = textValue(raw, 'composition')
  const composition = compositionText
    ? compositionText.split(';').map((part) => part.trim()).filter(Boolean).map((part) => {
        const idx = part.indexOf(':')
        return idx >= 0 ? { ingredient: part.slice(0, idx).trim(), strength: part.slice(idx + 1).trim() } : { ingredient: part }
      })
    : []
  const aliases = (textValue(raw, 'aliases') ?? '').split('|').map((a) => a.trim()).filter(Boolean)

  if (issues.length > 0) return { issues }
  const input: ProductInput = {
    skuCode,
    name,
    brand: textValue(raw, 'brand'),
    genericName: textValue(raw, 'genericName'),
    composition,
    strength: textValue(raw, 'strength'),
    dosageForm: textValue(raw, 'dosageForm'),
    route: textValue(raw, 'route'),
    releaseType: textValue(raw, 'releaseType'),
    manufacturer: textValue(raw, 'manufacturer'),
    packSizeBase: packSizeBase as number,
    packLabel,
    baseUnitLabel,
    boxesPerCase,
    barcode: textValue(raw, 'barcode'),
    category: textValue(raw, 'category'),
    defaultRack: textValue(raw, 'defaultRack'),
    splittable,
    aliases,
    rule: {
      effectiveFrom: businessDate(ctx),
      hsn,
      gstRateBp: gstRateBp as number,
      taxInclusive,
      schedule: schedule as ProductInput['rule']['schedule'],
      ...(prescriptionRequired === undefined ? {} : { prescriptionRequired }),
      classificationVerified,
      source: textValue(raw, 'classificationSource'),
      storageClass: textValue(raw, 'storageClass'),
    },
    provenance: { source: 'opening_import', batchId, sourceId: sourceIdRaw, importedAt: ctx.now().toISOString() },
  }
  return { input, issues }
}

function buildSupplierInput(raw: Record<string, unknown>, sourceIdRaw: string): { input?: SupplierInput; issues: RowIssue[] } {
  const issues: RowIssue[] = []
  const name = textValue(raw, 'name')
  if (!name) addIssue(issues, 'MISSING_FIELD', 'Name is required', 'name')
  const licenceRaw = textValue(raw, 'drugLicenceExpiry')
  let drugLicenceExpiry: string | null = null
  if (licenceRaw) {
    drugLicenceExpiry = parseDateFlexible(licenceRaw)
    if (!drugLicenceExpiry) addIssue(issues, 'INVALID_LICENCE_EXPIRY', 'Drug Licence Expiry must be a real date (YYYY-MM-DD or DD/MM/YYYY)', 'drugLicenceExpiry')
  }
  const intField = (key: string, label: string, fallback: number, min: number, max: number): number => {
    const rawValue = textValue(raw, key)
    if (rawValue === null) return fallback
    const parsed = parseQty(rawValue)
    if (parsed === null || parsed < min || parsed > max) {
      addIssue(issues, 'INVALID_TERMS', `${label} must be a whole number between ${min} and ${max}`, key)
      return fallback
    }
    return parsed
  }
  const paymentTermsDays = intField('paymentTermsDays', 'Payment Terms Days', 0, 0, 365)
  const leadTimeDays = intField('leadTimeDays', 'Lead Time Days', 0, 0, 365)
  const returnWindowDays = intField('returnWindowDays', 'Return Window Days', 30, 0, 365)
  const creditLimitRaw = textValue(raw, 'creditLimitPaise')
  let creditLimitPaise = 0
  if (creditLimitRaw !== null) {
    const parsed = parseMoneyToPaise(creditLimitRaw)
    if (parsed === null || parsed < 0) addIssue(issues, 'INVALID_CREDIT_LIMIT', 'Credit Limit must be a non-negative rupee amount', 'creditLimitPaise')
    else creditLimitPaise = parsed
  }
  const verifiedParsed = parseBoolCell(raw.returnTermsVerified, false)
  if (verifiedParsed.invalid) addIssue(issues, 'INVALID_BOOLEAN', 'Return Terms Verified must be Yes or No (or true/false)', 'returnTermsVerified')
  if (issues.length > 0) return { issues }
  const input: SupplierInput = {
    code: sourceIdRaw.trim(),
    name: name as string,
    gstin: textValue(raw, 'gstin'),
    drugLicenceNo: textValue(raw, 'drugLicenceNo'),
    drugLicenceExpiry,
    contactPerson: textValue(raw, 'contactPerson'),
    phone: textValue(raw, 'phone'),
    email: textValue(raw, 'email'),
    address: textValue(raw, 'address'),
    city: textValue(raw, 'city'),
    state: textValue(raw, 'state'),
    stateCode: textValue(raw, 'stateCode'),
    paymentTermsDays,
    creditLimitPaise,
    leadTimeDays,
    returnWindowDays,
    returnTermsVerified: verifiedParsed.value,
    active: true,
    notes: textValue(raw, 'notes'),
  }
  return { input, issues }
}

function buildCustomerInput(raw: Record<string, unknown>): { input?: CustomerInput; issues: RowIssue[] } {
  const issues: RowIssue[] = []
  const name = textValue(raw, 'name')
  if (!name) addIssue(issues, 'MISSING_FIELD', 'Name is required', 'name')
  const typeRaw = (textValue(raw, 'customerType') ?? 'individual').toLowerCase()
  if (!['individual', 'business'].includes(typeRaw)) addIssue(issues, 'INVALID_CUSTOMER_TYPE', 'Customer Type must be individual or business', 'customerType')
  const creditRaw = textValue(raw, 'creditLimitPaise')
  let creditLimitPaise = 0
  if (creditRaw !== null) {
    const parsed = parseMoneyToPaise(creditRaw)
    if (parsed === null || parsed < 0) addIssue(issues, 'INVALID_CREDIT_LIMIT', 'Credit Limit must be a non-negative rupee amount', 'creditLimitPaise')
    else creditLimitPaise = parsed
  }
  const consent = parseBoolCell(raw.consentReminders, false)
  if (consent.invalid) addIssue(issues, 'INVALID_BOOLEAN', 'Consent Reminders must be Yes or No (or true/false)', 'consentReminders')
  if (issues.length > 0) return { issues }
  const input: CustomerInput = {
    name: name as string,
    phone: textValue(raw, 'phone'),
    gstin: textValue(raw, 'gstin'),
    type: typeRaw as 'individual' | 'business',
    state: textValue(raw, 'stateCode'),
    address: textValue(raw, 'address'),
    creditLimitPaise,
    consent: consent.value,
    notes: textValue(raw, 'notes'),
    allowDuplicate: false,
  }
  return { input, issues }
}

interface ParsedLotFields {
  productRef: string
  batchNo: string
  expiryRaw: string
  expiryDate: string
  expiryPrecision: 'day' | 'month'
  qtyUnits: number
  unitCode: string | null
  mrpPaise: number
  totalCostPaise: number
  rack: string | null
  supplierRef: string | null
}

function parseLotFields(raw: Record<string, unknown>, bd: string): { fields?: ParsedLotFields; issues: RowIssue[] } {
  const issues: RowIssue[] = []
  const productRef = textValue(raw, 'productSourceId')
  if (!productRef) addIssue(issues, 'MISSING_FIELD', 'Product Source ID is required', 'productSourceId')
  const batchNo = textValue(raw, 'batchNo')
  if (!batchNo) addIssue(issues, 'MISSING_FIELD', 'Batch is required', 'batchNo')
  const expiryRaw = textValue(raw, 'expiry')
  let expiry: { expiryDate: string; expiryPrecision: 'day' | 'month' } | null = null
  if (!expiryRaw) addIssue(issues, 'MISSING_FIELD', 'Expiry is required (DD/MM/YYYY, YYYY-MM-DD or MM/YYYY)', 'expiry')
  else {
    expiry = parseExpiryFlexible(expiryRaw)
    if (!expiry) addIssue(issues, 'INVALID_EXPIRY', 'Expiry must be a real date as DD/MM/YYYY, YYYY-MM-DD or MM/YYYY (month-end)', 'expiry', { value: expiryRaw })
    else if (expiry.expiryDate < bd) addIssue(issues, 'EXPIRY_IN_PAST', `Expiry ${expiry.expiryDate} is before the store business date ${bd}; opening stock must still be saleable`, 'expiry', { expiryDate: expiry.expiryDate, businessDate: bd })
  }
  const qtyRaw = textValue(raw, 'qtyUnits')
  let qtyUnits: number | null = null
  if (!qtyRaw) addIssue(issues, 'MISSING_FIELD', 'Qty Units is required', 'qtyUnits')
  else {
    qtyUnits = parseQty(qtyRaw)
    if (qtyUnits === null || qtyUnits <= 0 || qtyUnits > 10_000_000) addIssue(issues, 'INVALID_QTY', 'Qty Units must be a positive whole number of purchase units', 'qtyUnits')
  }
  const mrpRaw = textValue(raw, 'mrpPaise')
  let mrpPaise: number | null = null
  if (!mrpRaw) addIssue(issues, 'MISSING_FIELD', 'MRP is required (rupees per pack)', 'mrpPaise')
  else {
    mrpPaise = parseMoneyToPaise(mrpRaw)
    if (mrpPaise === null || mrpPaise < 0) addIssue(issues, 'INVALID_MRP', 'MRP must be a non-negative rupee amount per pack', 'mrpPaise')
  }
  const costRaw = textValue(raw, 'totalCostPaise')
  let totalCostPaise: number | null = null
  if (!costRaw) addIssue(issues, 'MISSING_FIELD', 'Total Cost is required (rupees for the whole lot)', 'totalCostPaise')
  else {
    totalCostPaise = parseMoneyToPaise(costRaw)
    if (totalCostPaise === null || totalCostPaise < 0) addIssue(issues, 'INVALID_COST', 'Total Cost must be a non-negative rupee amount for the whole received quantity', 'totalCostPaise')
  }
  const rack = textValue(raw, 'rack')
  if (rack && rack.length > 40) addIssue(issues, 'INVALID_RACK', 'Rack must be at most 40 characters', 'rack')
  const supplierRef = textValue(raw, 'supplierSourceId')
  if (issues.length > 0 || !expiry || qtyUnits === null || mrpPaise === null || totalCostPaise === null) return { issues }
  return {
    fields: {
      productRef: productRef as string,
      batchNo: batchNo as string,
      expiryRaw: expiryRaw as string,
      expiryDate: expiry.expiryDate,
      expiryPrecision: expiry.expiryPrecision,
      qtyUnits,
      unitCode: textValue(raw, 'unitCode')?.toLowerCase() ?? null,
      mrpPaise,
      totalCostPaise,
      rack,
      supplierRef,
    },
    issues,
  }
}

interface ParsedBalanceFields {
  partyType: 'supplier' | 'customer'
  partyRef: string
  amountPaise: number
  asOfDate: string
  reference: string | null
  notes: string | null
}

function parseBalanceFields(raw: Record<string, unknown>, bd: string): { fields?: ParsedBalanceFields; issues: RowIssue[] } {
  const issues: RowIssue[] = []
  const partyTypeRaw = (textValue(raw, 'partyType') ?? '').toLowerCase()
  if (!partyTypeRaw) addIssue(issues, 'MISSING_FIELD', 'Party Type is required (supplier or customer)', 'partyType')
  else if (!['supplier', 'customer'].includes(partyTypeRaw)) addIssue(issues, 'INVALID_PARTY_TYPE', 'Party Type must be supplier or customer', 'partyType', { value: partyTypeRaw })
  const partyRef = textValue(raw, 'partySourceId')
  if (!partyRef) addIssue(issues, 'MISSING_FIELD', 'Party Source ID is required', 'partySourceId')
  const balanceRaw = textValue(raw, 'balancePaise')
  let amountPaise: number | null = null
  if (!balanceRaw) addIssue(issues, 'MISSING_FIELD', 'Opening Balance is required (rupees)', 'balancePaise')
  else {
    amountPaise = parseMoneyToPaise(balanceRaw)
    if (amountPaise === null || !Number.isSafeInteger(amountPaise)) addIssue(issues, 'INVALID_BALANCE', 'Opening Balance must be a rupee amount with at most two decimals', 'balancePaise')
    else if (amountPaise === 0) addIssue(issues, 'ZERO_BALANCE', 'Opening Balance must be non-zero; omit the row for a nil balance', 'balancePaise')
  }
  const asOfRaw = textValue(raw, 'asOfDate')
  let asOfDate = bd
  if (asOfRaw) {
    const parsed = parseDateFlexible(asOfRaw)
    if (!parsed) addIssue(issues, 'INVALID_AS_OF_DATE', 'As Of Date must be a real date (YYYY-MM-DD or DD/MM/YYYY)', 'asOfDate', { value: asOfRaw })
    else if (parsed > bd) addIssue(issues, 'FUTURE_DATE', `As Of Date ${parsed} is after the store business date ${bd}; opening balances cannot be dated in the future`, 'asOfDate', { asOfDate: parsed, businessDate: bd })
    else asOfDate = parsed
  }
  const reference = textValue(raw, 'reference')
  if (reference && reference.length > 80) addIssue(issues, 'INVALID_REFERENCE', 'Reference must be at most 80 characters', 'reference')
  const notes = textValue(raw, 'notes')
  if (notes && notes.length > 500) addIssue(issues, 'INVALID_NOTES', 'Notes must be at most 500 characters', 'notes')
  if (issues.length > 0 || amountPaise === null) return { issues }
  return {
    fields: {
      partyType: partyTypeRaw as 'supplier' | 'customer',
      partyRef: partyRef as string,
      amountPaise,
      asOfDate,
      reference,
      notes,
    },
    issues,
  }
}

// ---------------------------------------------------------------------------
// Existing-record reference resolution (existing targets, mapping, same batch)
// ---------------------------------------------------------------------------

function findProductByRef(db: Db, storeId: string, ref: string): ProductRow | undefined {
  const byId = db.prepare('SELECT * FROM products WHERE id = ? AND store_id = ?').get(ref, storeId) as ProductRow | undefined
  if (byId) return byId
  return db.prepare('SELECT * FROM products WHERE store_id = ? AND lower(sku_code) = lower(?)').get(storeId, ref) as ProductRow | undefined
}

function findSupplierByRef(db: Db, storeId: string, ref: string): ReturnType<typeof getSupplierRow> | undefined {
  const byId = db.prepare('SELECT * FROM suppliers WHERE id = ? AND store_id = ?').get(ref, storeId)
  if (byId) return byId as unknown as ReturnType<typeof getSupplierRow>
  return db.prepare('SELECT * FROM suppliers WHERE store_id = ? AND lower(code) = lower(?)').get(storeId, ref) as ReturnType<typeof getSupplierRow> | undefined
}

function findCustomerByRef(db: Db, storeId: string, ref: string): ReturnType<typeof getCustomerRow> | undefined {
  const byId = db.prepare('SELECT * FROM customers WHERE id = ? AND store_id = ?').get(ref, storeId)
  if (byId) return byId as unknown as ReturnType<typeof getCustomerRow>
  const digits = normalizePhoneDigits(ref)
  if (digits && digits.length >= 6) {
    const rows = db.prepare('SELECT * FROM customers WHERE store_id = ?').all(storeId) as unknown as Array<ReturnType<typeof getCustomerRow>>
    return rows.find((row) => normalizePhoneDigits(row.phone) === digits)
  }
  return undefined
}

/**
 * Resolve one mapping value (internal id, SKU for products, code for
 * suppliers, id/phone for customers) to an existing store-scoped target.
 * Throws 400 INVALID_MAPPING with the offending dataset/source/target.
 */
export function resolveMappingTarget(ctx: ServiceContext, dataset: MasterDataset, value: string): { id: string; label: string } {
  const storeId = ctx.actor.storeId
  const raw = String(value ?? '').trim()
  if (!raw) throw badRequest('INVALID_MAPPING', 'Mapping target must be a non-empty internal ID or code', { dataset, target: value })
  if (dataset === 'products') {
    const row = findProductByRef(ctx.db, storeId, raw)
    if (!row) throw badRequest('INVALID_MAPPING', `No product matches mapping target "${raw}" (use an internal product ID or exact SKU)`, { dataset, target: raw })
    return { id: row.id, label: `${row.name} (${row.sku_code})` }
  }
  if (dataset === 'suppliers') {
    const row = findSupplierByRef(ctx.db, storeId, raw)
    if (!row) throw badRequest('INVALID_MAPPING', `No supplier matches mapping target "${raw}" (use an internal supplier ID or code)`, { dataset, target: raw })
    return { id: row.id, label: `${row.name} (${row.code})` }
  }
  const row = findCustomerByRef(ctx.db, storeId, raw)
  if (!row) throw badRequest('INVALID_MAPPING', `No customer matches mapping target "${raw}" (use an internal customer ID or phone)`, { dataset, target: raw })
  return { id: row.id, label: row.name }
}

export function emptyImportMapping(): ResolvedMapping {
  return { products: {}, suppliers: {}, customers: {} }
}

export function parseImportMapping(json: string | null | undefined): ResolvedMapping {
  const parsed = fromJson<Partial<ResolvedMapping>>(json, {})
  return {
    products: parsed.products && typeof parsed.products === 'object' ? { ...parsed.products } : {},
    suppliers: parsed.suppliers && typeof parsed.suppliers === 'object' ? { ...parsed.suppliers } : {},
    customers: parsed.customers && typeof parsed.customers === 'object' ? { ...parsed.customers } : {},
  }
}


// ---------------------------------------------------------------------------
// Applying/previewing rows (shared by preview dry-run and approval)
// ---------------------------------------------------------------------------

interface RunResult {
  datasets: Partial<Record<ImportDataset, DatasetPreview>>
  counts: ImportCounts
  reconciliation: Reconciliation
}

function emptyCounts(): ImportCounts {
  return { total: 0, valid: 0, mapped: 0, error: 0, duplicate: 0, unmatched: 0 }
}

function emptyReconciliation(): Reconciliation {
  return {
    products: { created: [], reused: [] },
    suppliers: { created: [], reused: [] },
    customers: { created: [], reused: [] },
    openingLots: { count: 0, qtyBase: 0, totalCostPaise: 0, valuationPaise: 0, items: [] },
    openingBalances: {
      count: 0,
      supplierPayablePaise: 0,
      supplierAdvancePaise: 0,
      customerReceivablePaise: 0,
      customerAdvancePaise: 0,
      totalDebitPaise: 0,
      totalCreditPaise: 0,
      items: [],
    },
  }
}

function finalizeReconciliation(recon: Reconciliation): Reconciliation {
  const lots = recon.openingLots.items
  recon.openingLots.count = lots.length
  recon.openingLots.qtyBase = lots.reduce((sum, item) => sum + item.qtyBase, 0)
  recon.openingLots.totalCostPaise = lots.reduce((sum, item) => sum + item.totalCostPaise, 0)
  recon.openingLots.valuationPaise = lots.reduce((sum, item) => sum + item.valuationPaise, 0)
  const balances = recon.openingBalances.items
  recon.openingBalances.count = balances.length
  let supplierPayablePaise = 0
  let supplierAdvancePaise = 0
  let customerReceivablePaise = 0
  let customerAdvancePaise = 0
  let totalDebitPaise = 0
  let totalCreditPaise = 0
  for (const item of balances) {
    if (item.amountPaise > 0) totalDebitPaise += item.amountPaise
    else totalCreditPaise += -item.amountPaise
    if (item.partyType === 'supplier') {
      if (item.amountPaise > 0) supplierPayablePaise += item.amountPaise
      else supplierAdvancePaise += -item.amountPaise
    } else if (item.amountPaise > 0) customerReceivablePaise += item.amountPaise
    else customerAdvancePaise += -item.amountPaise
  }
  recon.openingBalances.supplierPayablePaise = supplierPayablePaise
  recon.openingBalances.supplierAdvancePaise = supplierAdvancePaise
  recon.openingBalances.customerReceivablePaise = customerReceivablePaise
  recon.openingBalances.customerAdvancePaise = customerAdvancePaise
  recon.openingBalances.totalDebitPaise = totalDebitPaise
  recon.openingBalances.totalCreditPaise = totalCreditPaise
  return recon
}

function basePreviewRow(row: ImportRowRecord, raw: Record<string, unknown>): PreviewRow {
  return {
    id: row.id,
    dataset: row.dataset,
    rowNo: row.row_no,
    sourceFile: row.source_file,
    sourceRow: row.source_row,
    sourceId: textValue(raw, SOURCE_KEY_BY_DATASET[row.dataset]),
    raw,
    outcome: 'error',
    action: 'blocked',
    issues: [],
    targetId: null,
    targetLabel: null,
    suggestedMapping: null,
    resolved: null,
  }
}

function applyErrorToPreview(p: PreviewRow, error: unknown, dataset: ImportDataset, rawSource: string): void {
  if (!(error instanceof AppError)) throw error
  const details = (error.details && typeof error.details === 'object' ? error.details : {}) as Record<string, unknown>
  p.issues.push({ code: error.code, message: error.message, ...(error.details === undefined ? {} : { details: error.details }) })
  p.action = 'blocked'
  const duplicateCodes = new Set(['SKU_EXISTS', 'BARCODE_AMBIGUOUS', 'SUPPLIER_CODE_EXISTS', 'DUPLICATE_CUSTOMER'])
  p.outcome = duplicateCodes.has(error.code) ? 'duplicate' : 'error'
  let targetId: string | null = null
  let targetLabel: string | null = null
  let matchedOn = 'contact'
  if (dataset === 'products' && error.code === 'SKU_EXISTS' && typeof details.productId === 'string') {
    targetId = details.productId
    targetLabel = typeof details.name === 'string' ? details.name : null
    matchedOn = 'sku'
  } else if (dataset === 'products' && error.code === 'BARCODE_AMBIGUOUS' && Array.isArray(details.existingVariants) && details.existingVariants.length > 0) {
    const first = details.existingVariants[0] as { id?: string; name?: string; skuCode?: string }
    targetId = typeof first.id === 'string' ? first.id : null
    targetLabel = first.name ? `${first.name}${first.skuCode ? ` (${first.skuCode})` : ''}` : null
    matchedOn = 'barcode'
  } else if (dataset === 'suppliers' && error.code === 'SUPPLIER_CODE_EXISTS' && typeof details.supplierId === 'string') {
    targetId = details.supplierId
    targetLabel = typeof details.name === 'string' ? details.name : null
    matchedOn = 'code'
  } else if (dataset === 'customers' && error.code === 'DUPLICATE_CUSTOMER' && typeof details.existingId === 'string') {
    targetId = details.existingId
    targetLabel = typeof details.existingName === 'string' ? details.existingName : null
    matchedOn = typeof details.matchedOn === 'string' ? details.matchedOn : 'contact'
  }
  if (targetId && (dataset === 'products' || dataset === 'suppliers' || dataset === 'customers')) {
    p.suggestedMapping = { dataset, sourceId: rawSource, targetId, targetLabel: targetLabel ?? targetId, matchedOn }
  }
}

/**
 * Run the entire import for a batch. `dryRun` uses a per-row SQLite savepoint so
 * preview shows the exact domain-service validation while rolling every write
 * back; the caller guarantees the transaction is rolled back (preview) or
 * throws (approval).
 */
function runImportRows(ctx: ServiceContext, batch: ImportBatchRow, rows: ImportRowRecord[], mapping: ResolvedMapping, dryRun: boolean): RunResult {
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const bd = businessDate(ctx)
  const now = ctx.now()
  const nowIso = now.toISOString()
  const recon = emptyReconciliation()
  const rowsByDataset = new Map<ImportDataset, ImportRowRecord[]>()
  for (const dataset of IMPORT_DATASETS) rowsByDataset.set(dataset, [])
  for (const row of rows) rowsByDataset.get(row.dataset)?.push(row)
  for (const list of rowsByDataset.values()) list.sort((a, b) => a.row_no - b.row_no)

  const applied = new Map<ImportDataset, Map<string, { batchId: string; targetId: string | null }>>()
  for (const dataset of IMPORT_DATASETS) {
    const map = new Map<string, { batchId: string; targetId: string | null }>()
    const records = db.prepare('SELECT source_key, batch_id, target_id FROM import_applied_items WHERE store_id = ? AND dataset = ?').all(storeId, dataset) as Array<{
      source_key: string
      batch_id: string
      target_id: string | null
    }>
    for (const record of records) map.set(record.source_key, { batchId: record.batch_id, targetId: record.target_id })
    applied.set(dataset, map)
  }

  const resolvedProducts = new Map<string, { id: string; skuCode: string; name: string; packSizeBase: number }>()
  const resolvedSuppliers = new Map<string, { id: string; code: string; name: string }>()
  const resolvedCustomers = new Map<string, { id: string; name: string; phone: string | null }>()
  const seenBalanceRefs = new Map<string, string>()

  // Reuse one fixed-name savepoint stack and cached prepared statements for every dry-run row: the
  // previous unique-name `db.exec('SAVEPOINT import_row_N')` compiled and discarded 2,000+ statements.
  const savepointStmt = dryRun ? db.prepare('SAVEPOINT import_row') : null
  const releaseStmt = dryRun ? db.prepare('RELEASE import_row') : null
  const rollbackStmt = dryRun ? db.prepare('ROLLBACK TO import_row') : null
  function runAttempt<T>(fn: () => T): T {
    if (!dryRun) return fn()
    savepointStmt!.run()
    try {
      const result = fn()
      releaseStmt!.run()
      return result
    } catch (error) {
      try {
        rollbackStmt!.run()
      } catch {
        /* the statement error may already have rolled back the savepoint */
      }
      try {
        releaseStmt!.run()
      } catch {
        /* ignore */
      }
      throw error
    }
  }

  function recordApplied(dataset: ImportDataset, sourceKey: string, targetId: string): void {
    if (dryRun) return
    db.prepare('INSERT INTO import_applied_items(id, store_id, dataset, source_key, batch_id, target_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      newId(),
      storeId,
      dataset,
      sourceKey,
      batch.id,
      targetId,
      nowIso,
    )
  }

  const datasets: Partial<Record<ImportDataset, DatasetPreview>> = {}
  const totalCounts = emptyCounts()

  for (const dataset of IMPORT_DATASETS) {
    const dsRows = rowsByDataset.get(dataset) ?? []
    if (dsRows.length === 0) continue
    const previewRows: PreviewRow[] = []
    const seenSources = new Set<string>()

    const resolveProductRef = (ref: string): ProductRow | undefined => {
      const key = normalizeSourceId(ref)
      const mappedId = mapping.products[key]
      if (mappedId) return db.prepare('SELECT * FROM products WHERE id = ? AND store_id = ?').get(mappedId, storeId) as ProductRow | undefined
      const created = resolvedProducts.get(key)
      if (created) return db.prepare('SELECT * FROM products WHERE id = ? AND store_id = ?').get(created.id, storeId) as ProductRow | undefined
      return findProductByRef(db, storeId, ref)
    }
    const resolveSupplierRef = (ref: string): { id: string; code: string; name: string } | undefined => {
      const key = normalizeSourceId(ref)
      const mappedId = mapping.suppliers[key]
      if (mappedId) {
        const row = db.prepare('SELECT * FROM suppliers WHERE id = ? AND store_id = ?').get(mappedId, storeId) as { id: string; code: string; name: string } | undefined
        return row ? { id: row.id, code: row.code, name: row.name } : undefined
      }
      const created = resolvedSuppliers.get(key)
      if (created) return created
      const row = findSupplierByRef(db, storeId, ref)
      return row ? { id: row.id, code: row.code, name: row.name } : undefined
    }
    const resolveCustomerRef = (ref: string): { id: string; name: string; phone: string | null } | undefined => {
      const key = normalizeSourceId(ref)
      const mappedId = mapping.customers[key]
      if (mappedId) {
        const row = db.prepare('SELECT * FROM customers WHERE id = ? AND store_id = ?').get(mappedId, storeId) as { id: string; name: string; phone: string | null } | undefined
        return row ? { id: row.id, name: row.name, phone: row.phone } : undefined
      }
      const created = resolvedCustomers.get(key)
      if (created) return created
      const row = findCustomerByRef(db, storeId, ref)
      return row ? { id: row.id, name: row.name, phone: row.phone } : undefined
    }

    for (const row of dsRows) {
      const raw = fromJson<Record<string, unknown>>(row.raw_json, {})
      const p = basePreviewRow(row, raw)
      const sourceKeyText = textValue(raw, SOURCE_KEY_BY_DATASET[dataset])
      const rawSource = sourceKeyText ?? ''
      const sourceKey = normalizeSourceId(rawSource)
      const sourceField = SOURCE_KEY_BY_DATASET[dataset]
      const sourceLabel = dataset === 'opening_lots' ? 'Lot Source ID' : 'Source ID'

      if (!rawSource) {
        p.outcome = 'error'
        p.issues.push({ code: 'MISSING_FIELD', message: `${sourceLabel} is required`, field: sourceField })
        previewRows.push(p)
        continue
      }
      if (rawSource.length > SOURCE_ID_MAX) {
        p.outcome = 'error'
        p.issues.push({ code: 'INVALID_SOURCE_ID', message: `${sourceLabel} must be at most ${SOURCE_ID_MAX} characters`, field: sourceField, details: { length: rawSource.length } })
        previewRows.push(p)
        continue
      }
      const duplicateInBatch = seenSources.has(sourceKey)
      seenSources.add(sourceKey)
      if (duplicateInBatch) {
        p.outcome = 'duplicate'
        p.issues.push({ code: 'DUPLICATE_SOURCE_ID', message: `This ${sourceLabel} appears on an earlier row of this batch; only the first row can be imported`, field: sourceField, details: { sourceId: rawSource } })
        previewRows.push(p)
        continue
      }

      // ---- products ----
      if (dataset === 'products') {
        const mappedId = mapping.products[sourceKey]
        if (mappedId) {
          const target = db.prepare('SELECT * FROM products WHERE id = ? AND store_id = ?').get(mappedId, storeId) as ProductRow | undefined
          if (!target) {
            p.outcome = 'error'
            p.issues.push({ code: 'MAPPING_TARGET_MISSING', message: `Mapped product ${mappedId} no longer exists; update the mapping`, field: sourceField })
          } else {
            p.outcome = 'mapped'
            p.action = 'reuse'
            p.targetId = target.id
            p.targetLabel = `${target.name} (${target.sku_code})`
            resolvedProducts.set(sourceKey, { id: target.id, skuCode: target.sku_code, name: target.name, packSizeBase: target.pack_size_base })
            recon.products.reused.push({ sourceId: rawSource, productId: target.id, skuCode: target.sku_code, name: target.name })
          }
          previewRows.push(p)
          continue
        }
        const previously = applied.get('products')?.get(sourceKey)
        if (previously) {
          p.outcome = 'duplicate'
          p.issues.push({ code: 'ALREADY_IMPORTED', message: `Source ID ${rawSource} was already imported in batch ${previously.batchId.slice(0, 8)}; map it to the existing product if you meant to reuse it`, field: sourceField, details: { batchId: previously.batchId, targetId: previously.targetId } })
          previewRows.push(p)
          continue
        }
        const built = buildProductInput(raw, batch.id, rawSource, ctx)
        if (!built.input) {
          p.outcome = 'error'
          p.issues.push(...built.issues)
          previewRows.push(p)
          continue
        }
        try {
          const created = runAttempt(() => createProduct(ctx, built.input as ProductInput, undefined, { skipCatalogueHistory: dryRun }))
          p.outcome = 'valid'
          p.action = 'create'
          p.targetId = dryRun ? null : created.product.id
          p.targetLabel = `${created.product.name} (${created.product.skuCode})`
          resolvedProducts.set(sourceKey, { id: created.product.id, skuCode: created.product.skuCode, name: created.product.name, packSizeBase: created.product.packSizeBase })
          recon.products.created.push({ sourceId: rawSource, productId: dryRun ? null : created.product.id, skuCode: created.product.skuCode, name: created.product.name })
          if (!dryRun) recordApplied('products', sourceKey, created.product.id)
        } catch (error) {
          applyErrorToPreview(p, error, dataset, rawSource)
        }
        previewRows.push(p)
        continue
      }

      // ---- suppliers ----
      if (dataset === 'suppliers') {
        const mappedId = mapping.suppliers[sourceKey]
        if (mappedId) {
          const target = db.prepare('SELECT * FROM suppliers WHERE id = ? AND store_id = ?').get(mappedId, storeId) as { id: string; code: string; name: string } | undefined
          if (!target) {
            p.outcome = 'error'
            p.issues.push({ code: 'MAPPING_TARGET_MISSING', message: `Mapped supplier ${mappedId} no longer exists; update the mapping`, field: sourceField })
          } else {
            p.outcome = 'mapped'
            p.action = 'reuse'
            p.targetId = target.id
            p.targetLabel = `${target.name} (${target.code})`
            resolvedSuppliers.set(sourceKey, { id: target.id, code: target.code, name: target.name })
            recon.suppliers.reused.push({ sourceId: rawSource, supplierId: target.id, code: target.code, name: target.name })
          }
          previewRows.push(p)
          continue
        }
        const previously = applied.get('suppliers')?.get(sourceKey)
        if (previously) {
          p.outcome = 'duplicate'
          p.issues.push({ code: 'ALREADY_IMPORTED', message: `Source ID ${rawSource} was already imported in batch ${previously.batchId.slice(0, 8)}; map it to the existing supplier if you meant to reuse it`, field: sourceField, details: { batchId: previously.batchId, targetId: previously.targetId } })
          previewRows.push(p)
          continue
        }
        const built = buildSupplierInput(raw, rawSource)
        if (!built.input) {
          p.outcome = 'error'
          p.issues.push(...built.issues)
          previewRows.push(p)
          continue
        }
        try {
          const created = runAttempt(() => createSupplier(ctx, built.input as SupplierInput))
          p.outcome = 'valid'
          p.action = 'create'
          p.targetId = dryRun ? null : created.supplier.id
          p.targetLabel = `${created.supplier.name} (${created.supplier.code})`
          resolvedSuppliers.set(sourceKey, { id: created.supplier.id, code: created.supplier.code, name: created.supplier.name })
          recon.suppliers.created.push({ sourceId: rawSource, supplierId: dryRun ? null : created.supplier.id, code: created.supplier.code, name: created.supplier.name })
          if (!dryRun) recordApplied('suppliers', sourceKey, created.supplier.id)
        } catch (error) {
          applyErrorToPreview(p, error, dataset, rawSource)
        }
        previewRows.push(p)
        continue
      }

      // ---- customers ----
      if (dataset === 'customers') {
        const mappedId = mapping.customers[sourceKey]
        if (mappedId) {
          const target = db.prepare('SELECT * FROM customers WHERE id = ? AND store_id = ?').get(mappedId, storeId) as { id: string; name: string; phone: string | null } | undefined
          if (!target) {
            p.outcome = 'error'
            p.issues.push({ code: 'MAPPING_TARGET_MISSING', message: `Mapped customer ${mappedId} no longer exists; update the mapping`, field: sourceField })
          } else {
            p.outcome = 'mapped'
            p.action = 'reuse'
            p.targetId = target.id
            p.targetLabel = target.name
            resolvedCustomers.set(sourceKey, { id: target.id, name: target.name, phone: target.phone })
            recon.customers.reused.push({ sourceId: rawSource, customerId: target.id, name: target.name })
          }
          previewRows.push(p)
          continue
        }
        const previously = applied.get('customers')?.get(sourceKey)
        if (previously) {
          p.outcome = 'duplicate'
          p.issues.push({ code: 'ALREADY_IMPORTED', message: `Source ID ${rawSource} was already imported in batch ${previously.batchId.slice(0, 8)}; map it to the existing customer if you meant to reuse it`, field: sourceField, details: { batchId: previously.batchId, targetId: previously.targetId } })
          previewRows.push(p)
          continue
        }
        const built = buildCustomerInput(raw)
        if (!built.input) {
          p.outcome = 'error'
          p.issues.push(...built.issues)
          previewRows.push(p)
          continue
        }
        try {
          const created = runAttempt(() => createCustomer(ctx, built.input as CustomerInput))
          p.outcome = 'valid'
          p.action = 'create'
          p.targetId = dryRun ? null : created.id
          p.targetLabel = created.name
          resolvedCustomers.set(sourceKey, { id: created.id, name: created.name, phone: created.phone })
          recon.customers.created.push({ sourceId: rawSource, customerId: dryRun ? null : created.id, name: created.name })
          if (!dryRun) recordApplied('customers', sourceKey, created.id)
        } catch (error) {
          applyErrorToPreview(p, error, dataset, rawSource)
        }
        previewRows.push(p)
        continue
      }

      // ---- opening lots ----
      if (dataset === 'opening_lots') {
        const previously = applied.get('opening_lots')?.get(sourceKey)
        if (previously) {
          p.outcome = 'duplicate'
          p.issues.push({ code: 'ALREADY_IMPORTED', message: `Lot Source ID ${rawSource} was already posted as opening stock in batch ${previously.batchId.slice(0, 8)}`, field: sourceField, details: { batchId: previously.batchId, targetId: previously.targetId } })
          previewRows.push(p)
          continue
        }
        const parsed = parseLotFields(raw, bd)
        if (!parsed.fields) {
          p.outcome = 'error'
          p.issues.push(...parsed.issues)
          previewRows.push(p)
          continue
        }
        const fields = parsed.fields
        const product = resolveProductRef(fields.productRef)
        if (!product) {
          p.outcome = 'unmatched'
          p.issues.push({
            code: 'UNMATCHED_PRODUCT',
            message: `No product matches Product Source ID "${fields.productRef}". Add it to the Products file, map this source ID to an existing product, or use an existing SKU.`,
            field: 'productSourceId',
            details: { reference: fields.productRef },
          })
          previewRows.push(p)
          continue
        }
        if (product.status !== 'active') {
          p.outcome = 'error'
          p.issues.push({ code: 'PRODUCT_ARCHIVED', message: `Product ${product.sku_code} (${product.name}) is archived; opening stock cannot be posted to an archived variant`, field: 'productSourceId', details: { productId: product.id, skuCode: product.sku_code } })
          previewRows.push(p)
          continue
        }
        let supplierId: string | null = null
        let supplierName: string | null = null
        if (fields.supplierRef) {
          const supplier = resolveSupplierRef(fields.supplierRef)
          if (!supplier) {
            p.outcome = 'error'
            p.issues.push({ code: 'UNKNOWN_SUPPLIER', message: `No supplier matches Supplier Source ID "${fields.supplierRef}". Add the supplier to this batch, map the source ID, or use an existing supplier code.`, field: 'supplierSourceId', details: { reference: fields.supplierRef } })
            previewRows.push(p)
            continue
          }
          supplierId = supplier.id
          supplierName = supplier.name
        }
        const units = getProductUnits(db, product.id)
        let unit = fields.unitCode ? units.find((u) => u.code.toLowerCase() === fields.unitCode) : undefined
        if (fields.unitCode && !unit) {
          p.outcome = 'error'
          p.issues.push({ code: 'UNKNOWN_UNIT', message: `Unit "${fields.unitCode}" is not configured for ${product.sku_code}. Available units: ${units.map((u) => u.code).join(', ')}`, field: 'unitCode', details: { productId: product.id, availableUnits: units.map((u) => ({ code: u.code, label: u.label, canPurchase: Boolean(u.can_purchase), factorToBase: u.factor_to_base })) } })
          previewRows.push(p)
          continue
        }
        if (unit && !unit.can_purchase) {
          p.outcome = 'error'
          p.issues.push({ code: 'UNIT_NOT_PURCHASABLE', message: `Unit "${unit.code}" is not purchasable for ${product.sku_code}; use a purchase unit such as pack or box`, field: 'unitCode', details: { availableUnits: units.filter((u) => u.can_purchase).map((u) => u.code) } })
          previewRows.push(p)
          continue
        }
        if (!unit) {
          const purchasable = units.filter((u) => u.can_purchase)
          if (purchasable.length === 1) unit = purchasable[0]
          else {
            p.outcome = 'error'
            p.issues.push({
              code: 'AMBIGUOUS_PACK',
              message: `Unit is required for ${product.sku_code}: it has ${purchasable.length} purchasable units (${purchasable.map((u) => u.code).join(', ')}). Enter the Unit explicitly rather than guessing.`,
              field: 'unitCode',
              details: { productId: product.id, options: purchasable.map((u) => ({ code: u.code, label: u.label, factorToBase: u.factor_to_base })) },
            })
            previewRows.push(p)
            continue
          }
        }
        const qtyBase = fields.qtyUnits * unit.factor_to_base
        if (!Number.isSafeInteger(qtyBase) || qtyBase <= 0) {
          p.outcome = 'error'
          p.issues.push({ code: 'INVALID_QTY', message: 'Quantity × unit factor is too large or not a positive whole number of base units', field: 'qtyUnits' })
          previewRows.push(p)
          continue
        }
        const landedCostMicros = roundHalfUp(fields.totalCostPaise * 1_000_000, qtyBase)
        const valuationPaise = roundHalfUp(landedCostMicros * qtyBase, 1_000_000)
        try {
          const lot = runAttempt(() => {
            const lotRow = createLot(db, {
              storeId,
              productId: product.id,
              supplierId,
              batchNo: fields.batchNo,
              // createLot accepts ISO day dates, or month-only labels ('MM/YYYY' / 'YYYY-MM') with month precision.
              expiryDate: fields.expiryPrecision === 'month' ? fields.expiryRaw : fields.expiryDate,
              expiryPrecision: fields.expiryPrecision,
              mrpPaise: fields.mrpPaise,
              packSizeBase: product.pack_size_base,
              rack: fields.rack ?? null,
              landedCostMicros,
              receivedBaseQty: qtyBase,
              isOpening: true,
              createdBy: ctx.actor.userId,
              now,
            })
            appendStockMovement(db, {
              storeId,
              lotId: lotRow.id,
              productId: product.id,
              type: 'opening',
              state: 'saleable',
              qtyDelta: qtyBase,
              sourceType: 'import_opening',
              sourceId: batch.id,
              reason: `Opening stock import ${batch.id.slice(0, 8)} · lot ${rawSource} · batch ${fields.batchNo}`,
              actorUserId: ctx.actor.userId,
              businessDate: bd,
              now,
            })
            return lotRow
          })
          p.outcome = 'valid'
          p.action = 'create'
          p.targetId = dryRun ? null : lot.id
          p.targetLabel = `Lot ${lot.batch_no} · ${product.name} · ${qtyBase} base`
          p.resolved = {
            productId: product.id,
            productSku: product.sku_code,
            productName: product.name,
            supplierId,
            supplierName,
            unitCode: unit.code,
            unitFactor: unit.factor_to_base,
            qtyUnits: fields.qtyUnits,
            qtyBase,
            expiryDate: lot.expiry_date,
            expiryPrecision: lot.expiry_precision,
            mrpPaise: fields.mrpPaise,
            landedCostMicros,
            totalCostPaise: fields.totalCostPaise,
            valuationPaise,
            rack: lot.rack,
          }
          recon.openingLots.items.push({
            sourceId: rawSource,
            lotId: dryRun ? null : lot.id,
            productId: product.id,
            batchNo: lot.batch_no,
            expiryDate: lot.expiry_date,
            expiryPrecision: lot.expiry_precision,
            qtyBase,
            mrpPaise: fields.mrpPaise,
            landedCostMicros,
            totalCostPaise: fields.totalCostPaise,
            valuationPaise,
            supplierId,
            rack: lot.rack,
          })
          if (!dryRun) recordApplied('opening_lots', sourceKey, lot.id)
        } catch (error) {
          applyErrorToPreview(p, error, dataset, rawSource)
        }
        previewRows.push(p)
        continue
      }

      // ---- opening balances ----
      if (dataset === 'opening_balances') {
        const previously = applied.get('opening_balances')?.get(sourceKey)
        if (previously) {
          p.outcome = 'duplicate'
          p.issues.push({ code: 'ALREADY_IMPORTED', message: `Balance Source ID ${rawSource} was already posted as an opening ledger entry in batch ${previously.batchId.slice(0, 8)}`, field: sourceField, details: { batchId: previously.batchId, targetId: previously.targetId } })
          previewRows.push(p)
          continue
        }
        const parsed = parseBalanceFields(raw, bd)
        if (!parsed.fields) {
          p.outcome = 'error'
          p.issues.push(...parsed.issues)
          previewRows.push(p)
          continue
        }
        const fields = parsed.fields
        const party = fields.partyType === 'supplier' ? resolveSupplierRef(fields.partyRef) : resolveCustomerRef(fields.partyRef)
        if (!party) {
          p.outcome = 'unmatched'
          p.issues.push({
            code: 'UNMATCHED_PARTY',
            message: `No ${fields.partyType} matches Party Source ID "${fields.partyRef}". Add the party to this batch, map the source ID to an existing ${fields.partyType}, or use an existing supplier code / customer id or phone.`,
            field: 'partySourceId',
            details: { partyType: fields.partyType, reference: fields.partyRef },
          })
          previewRows.push(p)
          continue
        }
        const reference = fields.reference
        const docNo = (reference ?? `OPEN-${rawSource.toUpperCase().replace(/[^A-Z0-9._/-]+/g, '-')}`).slice(0, 100)
        const existingRef = db
          .prepare("SELECT id FROM ledger_entries WHERE store_id = ? AND party_type = ? AND party_id = ? AND doc_type = 'opening' AND lower(COALESCE(doc_no, '')) = lower(?) LIMIT 1")
          .get(storeId, fields.partyType, party.id, docNo) as { id: string } | undefined
        const batchRefKey = `${fields.partyType}|${party.id}|${docNo.toLowerCase()}`
        if (existingRef || seenBalanceRefs.has(batchRefKey)) {
          p.outcome = 'duplicate'
          p.issues.push({
            code: 'DUPLICATE_OPENING_REFERENCE',
            message: `Opening reference "${docNo}" already exists for this ${fields.partyType}${existingRef ? ' (previous import or ledger entry)' : ' on an earlier row of this batch'}. Use a unique reference per opening balance.`,
            field: 'reference',
            details: { reference, docNo, existingEntryId: existingRef?.id ?? null, partyId: party.id, firstSourceId: seenBalanceRefs.get(batchRefKey) ?? null },
          })
          previewRows.push(p)
          continue
        }
        const description = `Opening ${fields.partyType} balance import${reference ? ` ${reference}` : ''}${fields.notes ? ` — ${fields.notes}` : ''}`.slice(0, 500)
        try {
          const entryId = runAttempt(() => {
            const id = newId()
            db.prepare(
              `INSERT INTO ledger_entries(id, store_id, party_type, party_id, entry_type, doc_type, doc_id, doc_no, doc_date, amount_paise, description, created_by, created_at)
               VALUES (?, ?, ?, ?, 'opening', 'opening', ?, ?, ?, ?, ?, ?, ?)`,
            ).run(id, storeId, fields.partyType, party.id, batch.id, docNo, fields.asOfDate, fields.amountPaise, description, ctx.actor.userId, nowIso)
            return id
          })
          seenBalanceRefs.set(batchRefKey, rawSource)
          p.outcome = 'valid'
          p.action = 'create'
          p.targetId = dryRun ? null : entryId
          p.targetLabel = `${fields.partyType} ${party.name} · ${docNo} · ${(fields.amountPaise / 100).toFixed(2)}`
          p.resolved = { partyType: fields.partyType, partyId: party.id, partyName: party.name, amountPaise: fields.amountPaise, docNo, docDate: fields.asOfDate, reference }
          recon.openingBalances.items.push({
            sourceId: rawSource,
            entryId: dryRun ? null : entryId,
            partyType: fields.partyType,
            partyId: party.id,
            partyName: party.name,
            amountPaise: fields.amountPaise,
            docNo,
            docDate: fields.asOfDate,
            reference,
          })
          if (!dryRun) recordApplied('opening_balances', sourceKey, entryId)
        } catch (error) {
          applyErrorToPreview(p, error, dataset, rawSource)
        }
        previewRows.push(p)
        continue
      }
    }

    const counts = emptyCounts()
    counts.total = previewRows.length
    for (const p of previewRows) counts[p.outcome] += 1
    totalCounts.total += counts.total
    totalCounts.valid += counts.valid
    totalCounts.mapped += counts.mapped
    totalCounts.error += counts.error
    totalCounts.duplicate += counts.duplicate
    totalCounts.unmatched += counts.unmatched
    datasets[dataset] = {
      dataset,
      label: IMPORT_DATASET_LABELS[dataset],
      rowCount: previewRows.length,
      ready: counts.error === 0 && counts.duplicate === 0 && counts.unmatched === 0,
      counts,
      rows: previewRows,
    }
  }

  finalizeReconciliation(recon)
  return { datasets, counts: totalCounts, reconciliation: recon }
}

function loadImportRows(db: Db, batchId: string): ImportRowRecord[] {
  return db
    .prepare(
      `SELECT * FROM import_rows WHERE batch_id = ? ORDER BY CASE dataset
         WHEN 'products' THEN 1 WHEN 'suppliers' THEN 2 WHEN 'customers' THEN 3 WHEN 'opening_lots' THEN 4 ELSE 5 END, row_no ASC`,
    )
    .all(batchId) as unknown as ImportRowRecord[]
}

function loadImportBatchRow(ctx: ServiceContext, batchId: string): ImportBatchRow {
  const row = ctx.db.prepare('SELECT * FROM import_batches WHERE id = ? AND store_id = ?').get(batchId, ctx.actor.storeId) as ImportBatchRow | undefined
  if (!row) throw notFound('Import batch')
  return row
}

function findApprovedDuplicate(db: Db, storeId: string, contentHash: string, excludeBatchId?: string): { id: string; approved_at: string | null } | undefined {
  return db
    .prepare("SELECT id, approved_at FROM import_batches WHERE store_id = ? AND content_hash = ? AND status = 'approved' AND id <> ? LIMIT 1")
    .get(storeId, contentHash, excludeBatchId ?? '') as { id: string; approved_at: string | null } | undefined
}

function mapBatchView(ctx: ServiceContext, batch: ImportBatchRow): ImportBatchView {
  const duplicate = batch.status === 'staged' ? findApprovedDuplicate(ctx.db, ctx.actor.storeId, batch.content_hash, batch.id) : undefined
  const summary = fromJson<{ reconciliation?: Reconciliation } | null>(batch.summary_json, null)
  return {
    id: batch.id,
    status: batch.status,
    contentHash: batch.content_hash,
    files: fromJson<StagedFile[]>(batch.files_json, []),
    mapping: parseImportMapping(batch.mapping_json),
    sourceLabel: batch.source_label,
    notes: batch.notes,
    rowCount: batch.row_count,
    createdBy: batch.created_by,
    createdAt: batch.created_at,
    updatedAt: batch.updated_at,
    approvedBy: batch.approved_by,
    approvedAt: batch.approved_at,
    cancelledBy: batch.cancelled_by,
    cancelledAt: batch.cancelled_at,
    duplicates: { approvedBatchId: duplicate?.id ?? null, approvedAt: duplicate?.approved_at ?? null },
    reconciliation: batch.status === 'approved' ? summary?.reconciliation ?? null : null,
  }
}

function buildPreview(ctx: ServiceContext, batch: ImportBatchRow, run: RunResult): ImportPreview {
  const duplicate = findApprovedDuplicate(ctx.db, ctx.actor.storeId, batch.content_hash, batch.id)
  const batchIssues: RowIssue[] = []
  if (duplicate) {
    batchIssues.push({
      code: 'DUPLICATE_IMPORT',
      message: `These exact files were already approved in import batch ${duplicate.id.slice(0, 8)}${duplicate.approved_at ? ` on ${duplicate.approved_at}` : ''}. Re-upload is rejected to prevent duplicate posting.`,
      details: { approvedBatchId: duplicate.id, approvedAt: duplicate.approved_at },
    })
  }
  const counts = run.counts
  const blockingRows = counts.error + counts.duplicate + counts.unmatched
  const readyDatasets = IMPORT_DATASETS.filter((dataset) => run.datasets[dataset]?.ready)
  const blockedDatasets = IMPORT_DATASETS.filter((dataset) => run.datasets[dataset] && !run.datasets[dataset]?.ready)
  const summary: ImportSummary = {
    totalRows: counts.total,
    validRows: counts.valid,
    mappedRows: counts.mapped,
    blockingRows,
    canApprove: counts.total > 0 && blockingRows === 0 && batchIssues.length === 0,
    readyDatasets,
    blockedDatasets,
    batchIssueCount: batchIssues.length,
  }
  return {
    generatedAt: ctx.now().toISOString(),
    batchId: batch.id,
    batchIssues,
    duplicates: { approvedBatchId: duplicate?.id ?? null, approvedAt: duplicate?.approved_at ?? null },
    datasets: run.datasets,
    counts,
    summary,
    reconciliation: run.reconciliation,
    result: null,
  }
}

function blockingRowsFor(preview: ImportPreview): Array<{ dataset: ImportDataset; rowNo: number; sourceId: string | null; outcome: RowOutcome; issues: RowIssue[] }> {
  const out: Array<{ dataset: ImportDataset; rowNo: number; sourceId: string | null; outcome: RowOutcome; issues: RowIssue[] }> = []
  for (const dataset of IMPORT_DATASETS) {
    const ds = preview.datasets[dataset]
    if (!ds) continue
    for (const row of ds.rows) {
      if (row.outcome === 'error' || row.outcome === 'duplicate' || row.outcome === 'unmatched') {
        out.push({ dataset, rowNo: row.rowNo, sourceId: row.sourceId, outcome: row.outcome, issues: row.issues })
      }
    }
  }
  return out.slice(0, 100)
}

/** Compute the preview for a staged batch by dry-running apply in a rolled-back transaction. */
export function computeImportPreview(ctx: ServiceContext, batchId: string): ImportPreview {
  // The dry run performs all domain writes then rolls them back; using file-backed temp storage keeps
  // thousands of temporary b-trees out of process RSS while WAL + FULL durability stay unchanged.
  return withFileTempStore(ctx.db, () => computeImportPreviewInner(ctx, batchId))
}

function computeImportPreviewInner(ctx: ServiceContext, batchId: string): ImportPreview {
  const batch = loadImportBatchRow(ctx, batchId)
  const rows = loadImportRows(ctx.db, batch.id)
  const mapping = parseImportMapping(batch.mapping_json)
  // Preview must show what the OWNER's approval would do, even when a stock
  // clerk (purchase.import) is looking at it. Approval is owner-only
  // (store.manage), so the dry-run uses the effective owner permission set and
  // its writes are always rolled back. The actor id stays the caller for
  // traceability; nothing from the dry-run persists.
  const previewCtx: ServiceContext = {
    ...ctx,
    actor: { ...ctx.actor, roles: ['owner'], permissions: new Set(ALL_PERMISSIONS) },
  }
  if (isInTransaction(ctx.db)) {
    // Caller already owns an immediate transaction (e.g. create/mapping update
    // inside writeRoute): use a savepoint so every dry-run write is rolled back
    // while the staging change itself stays in the outer transaction.
    ctx.db.exec('SAVEPOINT import_preview')
    let run: RunResult | null = null
    try {
      run = runImportRows(previewCtx, batch, rows, mapping, true)
    } catch (error) {
      try {
        ctx.db.exec('ROLLBACK TO import_preview')
      } catch {
        /* ignore */
      }
      try {
        ctx.db.exec('RELEASE import_preview')
      } catch {
        /* ignore */
      }
      throw error
    }
    ctx.db.exec('ROLLBACK TO import_preview')
    ctx.db.exec('RELEASE import_preview')
    return buildPreview(ctx, batch, run as RunResult)
  }
  // Standalone read: run the dry-run inside an immediate transaction and roll
  // it back via a sentinel so nothing (not even audit) can persist.
  let run: RunResult | null = null
  const sentinel = { __importPreviewRollback: true }
  try {
    withImmediate(ctx.db, () => {
      run = runImportRows(previewCtx, batch, rows, mapping, true)
      throw sentinel
    })
  } catch (error) {
    if (error !== sentinel) throw error
  }
  return buildPreview(ctx, batch, run as unknown as RunResult)
}

// ---------------------------------------------------------------------------
// Public service API
// ---------------------------------------------------------------------------

export function getImportBatch(ctx: ServiceContext, batchId: string): ImportBatchResponse {
  assertPermission(ctx, 'purchase.import')
  const batch = loadImportBatchRow(ctx, batchId)
  let preview: ImportPreview | null = null
  if (batch.status === 'staged') preview = computeImportPreview(ctx, batch.id)
  else if (batch.status === 'approved') preview = fromJson<ImportPreview | null>(batch.result_json, null)
  return { batch: mapBatchView(ctx, batch), preview }
}

export function listImportBatches(
  ctx: ServiceContext,
  query: { status?: string; limit?: number; offset?: number } = {},
): ImportBatchListResponse {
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
  const total = Number((ctx.db.prepare(`SELECT COUNT(*) AS c FROM import_batches WHERE ${whereSql}`).get(...(params as never[])) as { c: number }).c)
  const rows = ctx.db
    .prepare(`SELECT * FROM import_batches WHERE ${whereSql} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`)
    .all(...(params as never[]), limit, offset) as unknown as ImportBatchRow[]
  return { items: rows.map((row) => mapBatchView(ctx, row)), total, limit, offset }
}

export interface CreateImportBatchInput {
  files: ImportFileInput[]
  sourceLabel?: string | null
  notes?: string | null
}

export function createImportBatch(ctx: ServiceContext, input: CreateImportBatchInput): ImportBatchResponse {
  assertPermission(ctx, 'purchase.import')
  // Own the transaction inside withFileTempStore so the 2,000-row preview dry run can use file-backed
  // temp b-trees; WAL + FULL durability still apply to the real staging writes.
  return withFileTempStore(ctx.db, () =>
    withImmediate(ctx.db, () => {
    const files = Array.isArray(input.files) ? input.files : []
    if (files.length === 0) throw badRequest('VALIDATION_ERROR', 'At least one template file is required (CSV or XLSX)', { fields: ['files'] })
    if (files.length > MAX_FILES_PER_BATCH) throw unprocessable('IMPORT_TOO_MANY_FILES', `At most ${MAX_FILES_PER_BATCH} files can be staged in one batch`, { files: files.length })
    const now = ctx.now()
    const nowIso = now.toISOString()
    const stagedFiles: StagedFile[] = []
    const rowsToInsert: Array<{ dataset: ImportDataset; sourceRow: number; sourceId: string | null; raw: Record<string, unknown>; filename: string }> = []
    for (const file of files) {
      const dataset = file?.dataset
      if (!isImportDataset(dataset)) throw badRequest('INVALID_DATASET', `dataset must be one of: ${IMPORT_DATASETS.join(', ')}`, { dataset })
      const filename = String(file?.filename ?? '').trim()
      if (!filename) throw badRequest('VALIDATION_ERROR', 'filename is required for every uploaded file')
      const bytes = decodeBase64Strict(file?.contentBase64)
      const parsed = parseImportFile(dataset, filename, bytes, file?.columnMap ?? null)
      stagedFiles.push({ dataset, filename, format: parsed.format, sha256: parsed.sha256, sizeBytes: parsed.sizeBytes, rowCount: parsed.rows.length, columnMap: parsed.headers })
      for (const row of parsed.rows) rowsToInsert.push({ dataset, sourceRow: row.sourceRow, sourceId: row.sourceId, raw: row.raw, filename })
    }
    if (rowsToInsert.length > MAX_ROWS_PER_BATCH) throw unprocessable('IMPORT_TOO_MANY_ROWS', `At most ${MAX_ROWS_PER_BATCH} data rows can be staged in one batch`, { rows: rowsToInsert.length })
    const rowCount = rowsToInsert.length
    const contentHash = sha256Hex(stableStringify(stagedFiles.map((f) => ({ dataset: f.dataset, sha256: f.sha256 })).sort((a, b) => `${a.dataset}:${a.sha256}`.localeCompare(`${b.dataset}:${b.sha256}`))))
    const batchId = newId()
    ctx.db
      .prepare(
        `INSERT INTO import_batches(id, store_id, status, content_hash, files_json, mapping_json, source_label, notes, row_count, created_by, created_at, updated_at)
         VALUES (?, ?, 'staged', ?, ?, '{}', ?, ?, ?, ?, ?, ?)`,
      )
      .run(batchId, ctx.actor.storeId, contentHash, toJson(stagedFiles), cleanText(input.sourceLabel), cleanText(input.notes), rowCount, ctx.actor.userId, nowIso, nowIso)
    const counters = new Map<ImportDataset, number>()
    for (const row of rowsToInsert) {
      const rowNo = (counters.get(row.dataset) ?? 0) + 1
      counters.set(row.dataset, rowNo)
      ctx.db
        .prepare(
          `INSERT INTO import_rows(id, batch_id, store_id, dataset, row_no, source_file, source_row, source_id, raw_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(newId(), batchId, ctx.actor.storeId, row.dataset, rowNo, row.filename, row.sourceRow, normalizeSourceId(row.sourceId), toJson(row.raw), nowIso)
    }
    writeAudit(ctx.db, {
      storeId: ctx.actor.storeId,
      actorUserId: ctx.actor.userId,
      action: 'import.batch_staged',
      entityType: 'import_batch',
      entityId: batchId,
      after: { contentHash, files: stagedFiles, rowCount, sourceLabel: cleanText(input.sourceLabel), notes: cleanText(input.notes) },
      now,
    })
    // The raw row objects are no longer needed once import_rows are staged; drop references before the
    // preview dry run so they can be collected while it is in flight (response still contains preview.raw).
    rowsToInsert.length = 0
    stagedFiles.length = 0
    return getImportBatch(ctx, batchId)
  }),
  )
}

export interface MappingUpdateInput {
  mapping?: {
    products?: Record<string, string | null>
    suppliers?: Record<string, string | null>
    customers?: Record<string, string | null>
  }
}

interface MigrationBatchLink {
  id: string
  status: string
}

/** ON-03 linkage: any import batch managed by a migration run. Table may not exist in isolated unit DBs; fail open there. */
function migrationLinkedToImportBatch(ctx: ServiceContext, batchId: string): MigrationBatchLink | undefined {
  try {
    return ctx.db.prepare('SELECT id, status FROM migration_runs WHERE store_id = ? AND import_batch_id = ? LIMIT 1').get(ctx.actor.storeId, batchId) as MigrationBatchLink | undefined
  } catch (error) {
    // Only an isolated unit-test DB without the ON-03 table fails open; a real
    // production DB error must propagate rather than silently bypass the guard.
    if (/no such table:\s*migration_runs/i.test(String((error as { message?: unknown })?.message ?? ''))) return undefined
    throw error
  }
}

/**
 * Direct ON-02 approve/mapping/cancel must not bypass the ON-03 migration gate
 * for a batch whose migration run is still staged. The migration service calls
 * the ON-02 functions with `{ viaMigration: true }` inside its own workflow.
 */
function assertImportBatchNotMigrationManaged(ctx: ServiceContext, batchId: string, action: 'approve' | 'mapping' | 'cancel'): void {
  const linked = migrationLinkedToImportBatch(ctx, batchId)
  if (!linked || linked.status !== 'staged') return
  const route = action === 'approve' ? 'approve' : action === 'mapping' ? 'mapping' : 'cancel'
  const verb = action === 'approve' ? 'approval' : action === 'mapping' ? 'source-ID mapping change' : 'cancellation'
  throw conflict('MIGRATION_MANAGED_BATCH', `This opening-import batch is managed by staged ON-03 migration ${linked.id}. Direct ON-02 ${verb} is blocked: use the migration workflow at /api/migrations/${linked.id}/${route} so reconciliation, the pre-migration backup gate, cutover audit and report remain authoritative.`, {
    code: 'USE_MIGRATION_WORKFLOW',
    action,
    batchId,
    migrationId: linked.id,
    migrationStatus: linked.status,
    workflow: `/api/migrations/${linked.id}/${route}`,
  })
}

export function updateImportMapping(ctx: ServiceContext, batchId: string, input: MappingUpdateInput, options: { viaMigration?: boolean } = {}): ImportBatchResponse {
  assertPermission(ctx, 'purchase.import')
  return withImmediate(ctx.db, () => {
    const batch = loadImportBatchRow(ctx, batchId)
    if (!options.viaMigration) assertImportBatchNotMigrationManaged(ctx, batchId, 'mapping')
    if (batch.status !== 'staged') throw conflict('BATCH_NOT_EDITABLE', `Mapping can only be changed while a batch is staged (this batch is ${batch.status})`, { status: batch.status })
    const before = parseImportMapping(batch.mapping_json)
    const next: ResolvedMapping = { products: { ...before.products }, suppliers: { ...before.suppliers }, customers: { ...before.customers } }
    const patch = input?.mapping ?? {}
    for (const dataset of ['products', 'suppliers', 'customers'] as const) {
      const entries = patch[dataset]
      if (!entries || typeof entries !== 'object') continue
      for (const [rawKey, rawTarget] of Object.entries(entries)) {
        const key = normalizeSourceId(rawKey)
        if (!key) continue
        if (rawTarget === null || rawTarget === undefined || String(rawTarget).trim() === '') {
          delete next[dataset][key]
          continue
        }
        const target = resolveMappingTarget(ctx, dataset, String(rawTarget))
        next[dataset][key] = target.id
      }
    }
    const changed = stableStringify(before) !== stableStringify(next)
    if (changed) {
      ctx.db.prepare('UPDATE import_batches SET mapping_json = ?, updated_at = ? WHERE id = ? AND store_id = ?').run(toJson(next), ctx.now().toISOString(), batchId, ctx.actor.storeId)
      writeAudit(ctx.db, {
        storeId: ctx.actor.storeId,
        actorUserId: ctx.actor.userId,
        action: 'import.mapping_updated',
        entityType: 'import_batch',
        entityId: batchId,
        before: { mapping: before },
        after: { mapping: next },
        now: ctx.now(),
      })
    }
    return getImportBatch(ctx, batchId)
  })
}

export function approveImportBatch(ctx: ServiceContext, batchId: string, idempotencyKey: string | undefined, options: { viaMigration?: boolean } = {}): ImportBatchResponse & { preview: ImportPreview } {
  assertPermission(ctx, 'store.manage')
  const key = String(idempotencyKey ?? '').trim()
  if (!key) throw badRequest('VALIDATION_ERROR', 'An idempotencyKey (body or Idempotency-Key header) is required to approve an import; retry with the same key to replay safely')
  if (!options.viaMigration) assertImportBatchNotMigrationManaged(ctx, batchId, 'approve')
  return withIdempotentOperation<ImportBatchResponse & { preview: ImportPreview }>(
    ctx.db,
    { storeId: ctx.actor.storeId, key, operationType: 'import.approve', payload: { batchId }, now: ctx.now() },
    () => {
      const batch = loadImportBatchRow(ctx, batchId)
      if (batch.status === 'approved') throw conflict('BATCH_ALREADY_APPROVED', 'This import batch is already approved; no duplicate posting is possible. Use the original idempotencyKey to replay the result.', { batchId, approvedAt: batch.approved_at })
      if (batch.status === 'cancelled') throw conflict('BATCH_CANCELLED', 'A cancelled import batch cannot be approved; stage a new batch', { batchId, cancelledAt: batch.cancelled_at })
      const preflight = computeImportPreview(ctx, batch.id)
      if (preflight.duplicates.approvedBatchId) {
        throw conflict('DUPLICATE_IMPORT', 'An approved import batch already posted identical files; re-upload is rejected to prevent duplicate opening stock or balances', {
          approvedBatchId: preflight.duplicates.approvedBatchId,
          approvedAt: preflight.duplicates.approvedAt,
          batchId,
        })
      }
      if (!preflight.summary.canApprove) {
        throw conflict('IMPORT_NOT_READY', 'This import has blocking rows. Resolve invalid/duplicate/unmatched rows or mapping before approving; nothing was posted.', {
          summary: preflight.summary,
          batchIssues: preflight.batchIssues,
          blockingRows: blockingRowsFor(preflight),
        })
      }
      const rows = loadImportRows(ctx.db, batch.id)
      const mapping = parseImportMapping(batch.mapping_json)
      const run = runImportRows(ctx, batch, rows, mapping, false)
      const remaining = run.counts.error + run.counts.duplicate + run.counts.unmatched
      if (remaining > 0) {
        throw conflict('IMPORT_APPROVAL_FAILED', 'The import changed while approving (for example a concurrent master edit). Nothing was posted; refresh the preview and retry.', { counts: run.counts })
      }
      const now = ctx.now()
      const approvedAt = now.toISOString()
      const basePreview = buildPreview(ctx, { ...batch, status: 'approved' }, run)
      basePreview.batchIssues = []
      basePreview.duplicates = { approvedBatchId: null, approvedAt: null }
      basePreview.summary = { ...basePreview.summary, canApprove: false, blockingRows: 0, batchIssueCount: 0 }
      const auditEventId = writeAudit(ctx.db, {
        storeId: ctx.actor.storeId,
        actorUserId: ctx.actor.userId,
        action: 'import.approved',
        entityType: 'import_batch',
        entityId: batchId,
        before: { status: 'staged', contentHash: batch.content_hash, mapping, rowCount: batch.row_count },
        after: {
          status: 'approved',
          approvedAt,
          counts: run.counts,
          reconciliation: run.reconciliation,
          openingMovementSource: { sourceType: 'import_opening', sourceId: batchId, type: 'opening' },
          openingLedger: { entryType: 'opening', docType: 'opening', docId: batchId },
        },
        now,
      })
      const result: ApprovalResult = { batchId, approvedAt, approvedBy: ctx.actor.userId, counts: run.counts, reconciliation: run.reconciliation, auditEventId }
      basePreview.result = result
      const summaryJson = toJson({ counts: run.counts, reconciliation: run.reconciliation, result })
      const updatedRows = ctx.db
        .prepare("UPDATE import_batches SET status = 'approved', approved_by = ?, approved_at = ?, updated_at = ?, summary_json = ?, result_json = ? WHERE id = ? AND store_id = ? AND status = 'staged'")
        .run(ctx.actor.userId, approvedAt, approvedAt, summaryJson, toJson(basePreview), batchId, ctx.actor.storeId)
      if (Number(updatedRows.changes ?? 0) !== 1) throw conflict('IMPORT_APPROVAL_FAILED', 'The batch could not be marked approved; nothing was posted. Refresh and retry.', { batchId })
      const updated = loadImportBatchRow(ctx, batchId)
      return { batch: mapBatchView(ctx, updated), preview: basePreview }
    },
  )
}

export function cancelImportBatch(ctx: ServiceContext, batchId: string, input: { reason?: string | null } = {}, options: { viaMigration?: boolean } = {}): { batch: ImportBatchView } {
  assertPermission(ctx, 'purchase.import')
  return withImmediate(ctx.db, () => {
    const batch = loadImportBatchRow(ctx, batchId)
    if (!options.viaMigration) assertImportBatchNotMigrationManaged(ctx, batchId, 'cancel')
    if (batch.status === 'approved') throw conflict('BATCH_ALREADY_APPROVED', 'An approved import cannot be cancelled; opening stock/ledger corrections require their own audited workflows', { batchId })
    if (batch.status === 'cancelled') return { batch: mapBatchView(ctx, batch) }
    const now = ctx.now()
    ctx.db.prepare("UPDATE import_batches SET status = 'cancelled', cancelled_by = ?, cancelled_at = ?, updated_at = ? WHERE id = ? AND store_id = ? AND status = 'staged'").run(ctx.actor.userId, now.toISOString(), now.toISOString(), batchId, ctx.actor.storeId)
    writeAudit(ctx.db, {
      storeId: ctx.actor.storeId,
      actorUserId: ctx.actor.userId,
      action: 'import.batch_cancelled',
      entityType: 'import_batch',
      entityId: batchId,
      reason: cleanText(input.reason),
      before: { status: 'staged' },
      after: { status: 'cancelled' },
      now,
    })
    const updated = loadImportBatchRow(ctx, batchId)
    return { batch: mapBatchView(ctx, updated) }
  })
}

function cleanText(value: unknown): string | null {
  if (value === undefined || value === null) return null
  const s = String(value).trim()
  return s === '' ? null : s
}
