/**
 * Purchasing service (PUR-02..07 + PUR-03 import preview).
 *
 * A purchase is an editable draft until an owner/`purchase.post` actor posts
 * it. Posting is one `BEGIN IMMEDIATE` transaction: revalidate → create one
 * lot + one `purchase_receipt` stock movement per accepted line (physical
 * accepted stock only) → supplier payable (credit) or payment + allocation
 * (cash) → optional purchase-order receipt update → audit + idempotency record.
 *
 * Money conventions (all integer paise, no floats):
 *  - `ptrPaise` is the pre-tax price per *purchased unit* (the chosen
 *    `unitCode`, e.g. a strip of 10). `mrpPaise` is the MRP per product pack
 *    (`products.pack_size_base`), snapshotted into the lot.
 *  - line gross = ptrPaise * qtyUnits; line taxable = gross - discount;
 *    line tax = round(taxable * taxRateBp / 10000); line total = taxable + tax.
 *    Purchase PTR is treated as tax-exclusive (GST is input tax, not landed
 *    cost), so input tax is NOT included in effective cost.
 *  - header: subtotal = Σ line gross, discount = Σ line discounts (line
 *    discounts + allocated bill-level discount), taxable = Σ line taxable,
 *    tax = Σ line tax, total = taxable + tax + shipping + roundoff.
 *  - declaredTotalPaise (the supplier bill total) must reconcile with the
 *    computed total within 1 paise, else validation error `TOTAL_MISMATCH`.
 *  - acceptedUnits, rejectedUnits and shortUnits are PAID-unit quantities:
 *    accepted + rejected + short <= qtyUnits. Free scheme units are never
 *    rejected or short; they ride with the accepted paid receipt. Posted stock
 *    = acceptedBase + freeBase when acceptedBase > 0; if no paid unit is
 *    accepted, NO stock is posted for the line at all (free included) and a
 *    NO_ACCEPTED_STOCK warning is recorded. The payable is always the full
 *    computed invoice total for the billed quantities — rejected/short paid
 *    units do not reduce it here; a supplier return/credit note (claims flow)
 *    is the later adjustment.
 *  - effectiveUnitCostMicros = roundHalfUp((lineTaxable + allocatedShipping) *
 *    1e6 / (acceptedBase + freeBase)) when acceptedBase > 0, else 0. Input GST
 *    stays excluded from landed/effective cost. Shipping is allocated across
 *    lines by net (taxable) line value, falling back to accepted base / equal.
 *    Example: 10 paid + 2 free strips of 10 @ 6000 paise, tax 0 => 120 base
 *    units, taxable 60000 paise, 500000000 micros (₹5/base). Input GST stays
 *    excluded from effective/landed cost; shipping is allocated proportionally
 *    across line taxable amounts.
 *
 * Duplicate prevention: `invoice_no_normalized` strips non-alphanumerics and
 * uppercases, so "DD/2026/0042" and "dd 2026 0042" collide for the same
 * supplier. A posted purchase is unique by (store, supplier, normalized
 * invoice no) and by (store, source_fingerprint) (e.g. import content hash).
 * Drafts may be saved with a warning; posting returns 409 DUPLICATE_PURCHASE.
 * Posting requires an idempotency key (body `idempotencyKey` or
 * `Idempotency-Key` header); replays return the original response body.
 */
import type { Db } from '../db'
import { newId, toJson, fromJson, withImmediate, withIdempotentOperation, sha256Hex, stableStringify } from '../db'
import type { ServiceContext } from '../context'
import { assertPermission, businessDate } from '../context'
import { badRequest, conflict, notFound, unprocessable } from '../../shared/errors'
import { isIsoDate, normalizeExpiry, daysBetween } from '../../shared/dates'
import { allocateByWeights, roundHalfUp, parseRupeesToPaise } from '../../shared/money'
import { appendStockMovement, createLot, getProductUnits, getRuleForDate } from './inventory-core'
import { writeAudit } from '../audit'
import * as XLSX from 'xlsx'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface PurchaseRow {
  id: string
  store_id: string
  supplier_id: string
  invoice_no: string
  invoice_no_normalized: string | null
  invoice_date: string
  status: 'draft' | 'posted' | 'cancelled'
  source: string
  source_scan_id: string | null
  source_filename: string | null
  source_fingerprint: string | null
  notes: string | null
  payment_mode: 'credit' | 'cash'
  payment_amount_paise: number
  subtotal_paise: number
  discount_paise: number
  taxable_paise: number
  tax_paise: number
  shipping_paise: number
  roundoff_paise: number
  total_paise: number
  declared_total_paise: number | null
  reconciliation_note: string | null
  created_by: string
  created_at: string
  updated_at: string
  posted_by: string | null
  posted_at: string | null
}

export interface PurchaseLineRow {
  id: string
  purchase_id: string
  line_no: number
  product_id: string | null
  product_name_text: string | null
  batch_no: string | null
  expiry_date: string | null
  expiry_precision: 'day' | 'month'
  qty_units: number
  free_units: number
  accepted_units: number
  rejected_units: number
  short_units: number
  unit_code: string | null
  unit_factor: number
  qty_base: number
  free_base: number
  accepted_base: number
  rejected_base: number
  short_base: number
  ptr_paise: number
  mrp_paise: number
  discount_paise: number
  tax_rate_bp: number
  hsn: string | null
  taxable_paise: number
  tax_paise: number
  line_total_paise: number
  computed_total_paise: number
  effective_unit_cost_micros: number
  validation_errors_json: string
  source_row_json: string | null
  purchase_order_line_id: string | null
  created_at: string
  updated_at: string
}

export interface ValidationIssue {
  code: string
  message: string
  field?: string
  lineNo?: number
  scope?: 'header' | 'line'
  [key: string]: unknown
}

/** A line as accepted by the API/service (camelCase). Everything except the
 * physical/quantity context is optional so drafts can be saved partially and
 * invalid lines remain reviewable. */
export interface PurchaseLineInput {
  productId?: string | null
  productNameText?: string | null
  batchNo?: string | null
  expiryDate?: string | null
  expiryPrecision?: 'day' | 'month'
  qtyUnits?: number
  freeUnits?: number
  acceptedUnits?: number
  rejectedUnits?: number
  shortUnits?: number
  unitCode?: string | null
  ptrPaise?: number
  mrpPaise?: number
  discountPaise?: number
  taxRateBp?: number | null
  hsn?: string | null
  purchaseOrderLineId?: string | null
  sourceRowJson?: unknown
}

export interface PurchaseDraftInput {
  supplierId: string
  invoiceNo: string
  invoiceDate: string
  paymentMode?: 'credit' | 'cash'
  declaredTotalPaise?: number | null
  shippingPaise?: number
  billDiscountPaise?: number
  roundoffPaise?: number
  notes?: string | null
  source?: string
  sourceFingerprint?: string | null
  sourceScanId?: string | null
  sourceFilename?: string | null
  lines: PurchaseLineInput[]
}

export interface PurchasePatchInput {
  supplierId?: string
  invoiceNo?: string
  invoiceDate?: string
  paymentMode?: 'credit' | 'cash'
  declaredTotalPaise?: number | null
  shippingPaise?: number
  billDiscountPaise?: number
  roundoffPaise?: number
  notes?: string | null
  source?: string
  sourceFingerprint?: string | null
  sourceScanId?: string | null
  sourceFilename?: string | null
  lines?: PurchaseLineInput[]
}

export interface PurchaseListQuery {
  status?: string
  supplierId?: string
  from?: string
  to?: string
  q?: string
  limit?: number
  offset?: number
}

interface SupplierLite {
  id: string
  store_id: string
  code: string
  name: string
  active: number
}

interface ProductLite {
  id: string
  store_id: string
  sku_code: string
  name: string
  pack_size_base: number
  default_rack: string | null
  status: 'active' | 'archived'
}

interface Evaluation {
  lines: PurchaseLineRow[]
  lineErrors: Map<string, ValidationIssue[]>
  lineWarnings: Map<string, ValidationIssue[]>
  headerErrors: ValidationIssue[]
  warnings: ValidationIssue[]
  header: {
    subtotalPaise: number
    discountPaise: number
    taxablePaise: number
    taxPaise: number
    shippingPaise: number
    roundoffPaise: number
    totalPaise: number
  }
  valid: boolean
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

export function normalizeInvoiceNo(raw: string): string {
  return String(raw ?? '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
}

function intOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) ? value : fallback
}

function getSupplierRow(db: Db, storeId: string, id: string): SupplierLite | undefined {
  return db.prepare('SELECT id, store_id, code, name, active FROM suppliers WHERE id = ? AND store_id = ?').get(id, storeId) as SupplierLite | undefined
}

function getProductLite(db: Db, storeId: string, id: string): ProductLite | undefined {
  return db
    .prepare('SELECT id, store_id, sku_code, name, pack_size_base, default_rack, status FROM products WHERE id = ? AND store_id = ?')
    .get(id, storeId) as ProductLite | undefined
}

export function getPurchaseRow(db: Db, storeId: string, id: string): PurchaseRow {
  const row = db.prepare('SELECT * FROM purchases WHERE id = ? AND store_id = ?').get(id, storeId) as PurchaseRow | undefined
  if (!row) throw notFound('Purchase')
  return row
}

function getPurchaseLines(db: Db, purchaseId: string): PurchaseLineRow[] {
  return db.prepare('SELECT * FROM purchase_lines WHERE purchase_id = ? ORDER BY line_no ASC, id ASC').all(purchaseId) as unknown as PurchaseLineRow[]
}

function assertCanManage(ctx: ServiceContext): void {
  assertPermission(ctx, 'purchase.manage')
}

// ---------------------------------------------------------------------------
// Line preparation (applies pack defaults, tax-rule defaults and bill-level
// discount allocation at save time so later re-validation is deterministic).
// ---------------------------------------------------------------------------

function applyRuleDefaults(
  db: Db,
  storeId: string,
  businessDateIso: string,
  productId: string | null,
  taxRateBp: number | null | undefined,
  hsn: string | null | undefined,
): { taxRateBp: number; hsn: string | null } {
  const product = productId ? getProductLite(db, storeId, productId) : undefined
  const rule = product ? getRuleForDate(db, storeId, product.id, businessDateIso) : null
  const rate = taxRateBp === undefined || taxRateBp === null ? rule?.gst_rate_bp ?? 0 : taxRateBp
  const cleanHsn = typeof hsn === 'string' && hsn.trim() !== '' ? hsn.trim() : rule?.hsn ?? null
  return { taxRateBp: rate, hsn: cleanHsn }
}

function prepareLineInserts(
  db: Db,
  ctx: ServiceContext,
  storeId: string,
  businessDateIso: string,
  inputLines: PurchaseLineInput[],
  billDiscountPaise: number,
  nowIso: string,
): Array<Omit<PurchaseLineRow, 'id' | 'purchase_id'>> {
  const billDiscount = intOr(billDiscountPaise, 0)
  if (!Number.isInteger(billDiscountPaise) || billDiscount < 0) {
    throw badRequest('INVALID_BILL_DISCOUNT', 'Bill-level discount must be a non-negative integer paise amount')
  }
  // Keep a negative discount as supplied so line validation can flag it (do
  // not silently coerce invalid money to zero).
  const ownDiscounts = inputLines.map((l) => (Number.isInteger(l.discountPaise) ? (l.discountPaise as number) : 0))
  const weights = inputLines.map((l, i) => {
    const qty = Number.isInteger(l.qtyUnits) && (l.qtyUnits as number) > 0 ? (l.qtyUnits as number) : 0
    const ptr = Number.isInteger(l.ptrPaise) && (l.ptrPaise as number) >= 0 ? (l.ptrPaise as number) : 0
    return Math.max(0, qty * ptr - Math.max(0, ownDiscounts[i]))
  })
  const totalWeight = weights.reduce((a, b) => a + b, 0)
  if (billDiscount > totalWeight) {
    throw badRequest('BILL_DISCOUNT_EXCEEDS_SUBTOTAL', 'Bill-level discount cannot exceed the discounted line subtotal', {
      billDiscountPaise: billDiscount,
      availablePaise: totalWeight,
    })
  }
  const shares = billDiscount > 0 ? allocateByWeights(billDiscount, weights) : inputLines.map(() => 0)

  return inputLines.map((l, index) => {
    const productId = typeof l.productId === 'string' && l.productId.trim() !== '' ? l.productId.trim() : null
    const qtyUnits = intOr(l.qtyUnits, 0)
    const freeUnits = intOr(l.freeUnits, 0)
    const rejectedUnits = intOr(l.rejectedUnits, 0)
    const shortUnits = intOr(l.shortUnits, 0)
    // `acceptedUnits` counts accepted *paid* units. Free units ride along
    // separately (`freeBase`) and are added to accepted stock at posting, so
    // effective cost divides by acceptedBase + freeBase without double counting.
    const acceptedUnits =
      l.acceptedUnits === undefined || l.acceptedUnits === null
        ? Math.max(0, qtyUnits - rejectedUnits - shortUnits)
        : intOr(l.acceptedUnits, 0)
    const defaults = applyRuleDefaults(db, storeId, businessDateIso, productId, l.taxRateBp, l.hsn)
    const expiryPrecision: 'day' | 'month' = l.expiryPrecision === 'month' ? 'month' : 'day'
    return {
      line_no: index + 1,
      product_id: productId,
      product_name_text: typeof l.productNameText === 'string' && l.productNameText.trim() !== '' ? l.productNameText.trim() : null,
      batch_no: typeof l.batchNo === 'string' ? l.batchNo.trim() : null,
      expiry_date: typeof l.expiryDate === 'string' && l.expiryDate.trim() !== '' ? l.expiryDate.trim() : null,
      expiry_precision: expiryPrecision,
      qty_units: qtyUnits,
      free_units: freeUnits,
      accepted_units: acceptedUnits,
      rejected_units: rejectedUnits,
      short_units: shortUnits,
      unit_code: typeof l.unitCode === 'string' && l.unitCode.trim() !== '' ? l.unitCode.trim() : null,
      unit_factor: 1,
      qty_base: 0,
      free_base: 0,
      accepted_base: 0,
      rejected_base: 0,
      short_base: 0,
      ptr_paise: intOr(l.ptrPaise, 0),
      mrp_paise: intOr(l.mrpPaise, 0),
      discount_paise: ownDiscounts[index] + shares[index],
      tax_rate_bp: defaults.taxRateBp,
      hsn: defaults.hsn,
      taxable_paise: 0,
      tax_paise: 0,
      line_total_paise: 0,
      computed_total_paise: 0,
      effective_unit_cost_micros: 0,
      validation_errors_json: '[]',
      source_row_json: l.sourceRowJson === undefined || l.sourceRowJson === null ? null : toJson(l.sourceRowJson),
      purchase_order_line_id:
        typeof l.purchaseOrderLineId === 'string' && l.purchaseOrderLineId.trim() !== '' ? l.purchaseOrderLineId.trim() : null,
      created_at: nowIso,
      updated_at: nowIso,
    }
  })
}

function insertPurchaseLines(
  db: Db,
  purchaseId: string,
  rows: Array<Omit<PurchaseLineRow, 'id' | 'purchase_id'>>,
): void {
  const stmt = db.prepare(
    `INSERT INTO purchase_lines(id, purchase_id, line_no, product_id, product_name_text, batch_no, expiry_date, expiry_precision,
       qty_units, free_units, accepted_units, rejected_units, short_units, unit_code, unit_factor,
       qty_base, free_base, accepted_base, rejected_base, short_base, ptr_paise, mrp_paise, discount_paise,
       tax_rate_bp, hsn, taxable_paise, tax_paise, line_total_paise, computed_total_paise, effective_unit_cost_micros,
       validation_errors_json, source_row_json, purchase_order_line_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  for (const r of rows) {
    stmt.run(
      newId(), purchaseId, r.line_no, r.product_id, r.product_name_text, r.batch_no, r.expiry_date, r.expiry_precision,
      r.qty_units, r.free_units, r.accepted_units, r.rejected_units, r.short_units, r.unit_code, r.unit_factor,
      r.qty_base, r.free_base, r.accepted_base, r.rejected_base, r.short_base, r.ptr_paise, r.mrp_paise, r.discount_paise,
      r.tax_rate_bp, r.hsn, r.taxable_paise, r.tax_paise, r.line_total_paise, r.computed_total_paise, r.effective_unit_cost_micros,
      r.validation_errors_json, r.source_row_json, r.purchase_order_line_id, r.created_at, r.updated_at,
    )
  }
}

// ---------------------------------------------------------------------------
// Central validation / calculation
// ---------------------------------------------------------------------------

interface PoLineContext {
  id: string
  order_id: string
  order_status: string
  order_supplier_id: string
  product_id: string
}

function lookupPoLine(db: Db, storeId: string, orderLineId: string): PoLineContext | undefined {
  return db
    .prepare(
      `SELECT pol.id AS id, pol.order_id AS order_id, po.status AS order_status, po.supplier_id AS order_supplier_id, pol.product_id AS product_id
       FROM purchase_order_lines pol JOIN purchase_orders po ON po.id = pol.order_id
       WHERE pol.id = ? AND po.store_id = ?`,
    )
    .get(orderLineId, storeId) as PoLineContext | undefined
}

/**
 * Evaluate a draft against the current catalogue, supplier, stock and PO state.
 * Pure with respect to the database (no writes); callers persist with
 * `persistEvaluation`. Never call for posted purchases: historical amounts
 * are frozen snapshots.
 */
function evaluateDraft(db: Db, storeId: string, businessDateIso: string, purchase: PurchaseRow, lines: PurchaseLineRow[]): Evaluation {
  const headerErrors: ValidationIssue[] = []
  const warnings: ValidationIssue[] = []
  const lineErrors = new Map<string, ValidationIssue[]>()
  const lineWarnings = new Map<string, ValidationIssue[]>()
  const evaluated: PurchaseLineRow[] = lines.map((line) => ({ ...line }))
  const grossByLine = new Map<string, number>()

  // --- header: supplier / invoice identity --------------------------------
  const supplier = getSupplierRow(db, storeId, purchase.supplier_id)
  if (!supplier) {
    headerErrors.push({ code: 'SUPPLIER_NOT_FOUND', message: 'Select a supplier recorded in the supplier master', field: 'supplierId', scope: 'header' })
  } else if (!supplier.active) {
    headerErrors.push({
      code: 'SUPPLIER_ARCHIVED',
      message: `Supplier ${supplier.name} (${supplier.code}) is archived. Reactivate it before receiving new purchases.`,
      field: 'supplierId',
      scope: 'header',
    })
  }
  if (!purchase.invoice_no || purchase.invoice_no.trim() === '') {
    headerErrors.push({ code: 'INVOICE_NO_REQUIRED', message: 'Supplier invoice number is required', field: 'invoiceNo', scope: 'header' })
  } else if (normalizeInvoiceNo(purchase.invoice_no) === '') {
    headerErrors.push({ code: 'INVOICE_NO_REQUIRED', message: 'Supplier invoice number must contain at least one letter or digit', field: 'invoiceNo', scope: 'header' })
  }
  if (!purchase.invoice_date || !isIsoDate(purchase.invoice_date)) {
    headerErrors.push({ code: 'INVALID_INVOICE_DATE', message: 'Invoice date must be a real date (YYYY-MM-DD)', field: 'invoiceDate', scope: 'header' })
  }
  if (lines.length === 0) {
    headerErrors.push({ code: 'NO_LINES', message: 'Add at least one purchase line', field: 'lines', scope: 'header' })
  }
  if (!Number.isInteger(purchase.shipping_paise) || purchase.shipping_paise < 0) {
    headerErrors.push({ code: 'INVALID_SHIPPING', message: 'Shipping must be a non-negative integer paise amount', field: 'shippingPaise', scope: 'header' })
  }
  if (!Number.isInteger(purchase.roundoff_paise)) {
    headerErrors.push({ code: 'INVALID_ROUNDOFF', message: 'Round-off must be an integer paise amount', field: 'roundoffPaise', scope: 'header' })
  }

  // --- pass 1: per-line validation and base quantities ---------------------
  evaluated.forEach((line, index) => {
    const errors: ValidationIssue[] = []
    const lineWarnList: ValidationIssue[] = []
    const push = (code: string, message: string, field?: string, extra?: Record<string, unknown>) =>
      errors.push({ code, message, ...(field ? { field } : {}), lineNo: index + 1, scope: 'line', ...(extra ?? {}) })
    const warn = (code: string, message: string, field?: string, extra?: Record<string, unknown>) =>
      lineWarnList.push({ code, message, ...(field ? { field } : {}), lineNo: index + 1, scope: 'line', ...(extra ?? {}) })

    const product = line.product_id ? getProductLite(db, storeId, line.product_id) : undefined
    let productActive = false
    if (!line.product_id) {
      if (line.product_name_text) {
        push('PRODUCT_UNMATCHED', `Product "${line.product_name_text}" is not mapped to a catalogue product`, 'productId')
      } else {
        push('PRODUCT_REQUIRED', 'Select a catalogue product for this line', 'productId')
      }
    } else if (!product) {
      push('PRODUCT_NOT_FOUND', 'The selected product does not exist in this store', 'productId')
    } else {
      productActive = product.status === 'active'
      if (!productActive) push('PRODUCT_ARCHIVED', `Product "${product.name}" is archived and cannot be received`, 'productId')
    }

    // Unit / pack conversion.
    let unitFactor = line.unit_factor > 0 ? line.unit_factor : 1
    let resolvedUnitCode = line.unit_code
    if (product) {
      const units = getProductUnits(db, product.id)
      const byCode = line.unit_code ? units.find((u) => u.code === line.unit_code) : undefined
      if (line.unit_code && !byCode) {
        push('INVALID_UNIT', `Unit "${line.unit_code}" is not configured for ${product.name}`, 'unitCode', { unitCode: line.unit_code })
        resolvedUnitCode = line.unit_code
        unitFactor = 1
      } else {
        const chosen = byCode ?? units.find((u) => u.is_default_purchase === 1) ?? units.find((u) => u.factor_to_base === 1) ?? units[0]
        if (!chosen) {
          push('INVALID_PACK', `No purchase unit is configured for ${product.name}`, 'unitCode')
          unitFactor = 1
          resolvedUnitCode = line.unit_code
        } else {
          resolvedUnitCode = chosen.code
          unitFactor = chosen.factor_to_base
          if (!chosen.can_purchase) {
            push(
              'UNIT_NOT_PURCHASABLE',
              `Unit "${chosen.code}" cannot be purchased for ${product.name}; choose a purchase pack`,
              'unitCode',
              { unitCode: chosen.code },
            )
          }
          const pack = product.pack_size_base
          if (pack > 0 && !(unitFactor % pack === 0 || pack % unitFactor === 0)) {
            push(
              'INVALID_PACK',
              `Pack conversion mismatch: unit "${chosen.code}" (×${unitFactor}) does not divide or multiply the product pack of ${pack} base units`,
              'unitCode',
              { unitCode: chosen.code, unitFactor, packSizeBase: pack },
            )
          }
        }
      }
    } else if (line.unit_code) {
      resolvedUnitCode = line.unit_code
    }

    // Quantities.
    const qtyUnits = line.qty_units
    const freeUnits = line.free_units
    const acceptedUnits = line.accepted_units
    const rejectedUnits = line.rejected_units
    const shortUnits = line.short_units
    if (!Number.isInteger(qtyUnits) || qtyUnits < 1) push('INVALID_QTY', 'Paid quantity must be a positive whole number of units', 'qtyUnits', { value: qtyUnits })
    if (!Number.isInteger(freeUnits) || freeUnits < 0) push('INVALID_FREE_QTY', 'Free quantity must be a non-negative whole number of units', 'freeUnits', { value: freeUnits })
    if (!Number.isInteger(acceptedUnits) || acceptedUnits < 0) push('INVALID_ACCEPTED_QTY', 'Accepted quantity must be a non-negative whole number of units', 'acceptedUnits', { value: acceptedUnits })
    if (!Number.isInteger(rejectedUnits) || rejectedUnits < 0) push('INVALID_REJECTED_QTY', 'Rejected quantity must be a non-negative whole number of units', 'rejectedUnits', { value: rejectedUnits })
    if (!Number.isInteger(shortUnits) || shortUnits < 0) push('INVALID_SHORT_QTY', 'Short quantity must be a non-negative whole number of units', 'shortUnits', { value: shortUnits })
    const qtySafe = Number.isInteger(qtyUnits) && qtyUnits > 0 ? qtyUnits : 0
    const freeSafe = Number.isInteger(freeUnits) && freeUnits >= 0 ? freeUnits : 0
    const acceptedSafe = Number.isInteger(acceptedUnits) && acceptedUnits >= 0 ? acceptedUnits : 0
    const rejectedSafe = Number.isInteger(rejectedUnits) && rejectedUnits >= 0 ? rejectedUnits : 0
    const shortSafe = Number.isInteger(shortUnits) && shortUnits >= 0 ? shortUnits : 0
    // accepted / rejected / short are PAID-unit quantities. Free scheme units
    // can never be rejected or short: they ride with the accepted paid receipt.
    // Therefore the physical accounting domain is the paid quantity only.
    if (acceptedSafe > qtySafe) {
      push('ACCEPTED_EXCEEDS_BILLED', `Accepted paid units (${acceptedSafe}) cannot exceed the paid quantity (${qtySafe}); free units are recorded separately in freeUnits`, 'acceptedUnits', {
        acceptedUnits: acceptedSafe,
        qtyUnits: qtySafe,
        freeUnits: freeSafe,
      })
    }
    if (acceptedSafe + rejectedSafe + shortSafe > qtySafe) {
      push(
        'QUANTITY_EXCEEDS_BILLED',
        `Accepted + rejected + short (${acceptedSafe + rejectedSafe + shortSafe}) cannot exceed the paid quantity (${qtySafe}); free scheme units (${freeSafe}) are not paid units and cannot be rejected or short`,
        'acceptedUnits',
        {
          acceptedUnits: acceptedSafe,
          rejectedUnits: rejectedSafe,
          shortUnits: shortSafe,
          qtyUnits: qtySafe,
          freeUnits: freeSafe,
          billedUnits: qtySafe,
        },
      )
    } else if (acceptedSafe + rejectedSafe + shortSafe < qtySafe) {
      warn(
        'UNACCOUNTED_QUANTITY',
        `${qtySafe - acceptedSafe - rejectedSafe - shortSafe} paid unit(s) are not marked accepted, rejected or short`,
        'acceptedUnits',
        { unaccountedUnits: qtySafe - acceptedSafe - rejectedSafe - shortSafe },
      )
    }

    // Batch and expiry (validated against the store business date).
    const batchNo = typeof line.batch_no === 'string' ? line.batch_no.trim() : ''
    if (!batchNo) push('BATCH_REQUIRED', 'Batch number is required', 'batchNo')
    let expiryIso: string | null = null
    const precision: 'day' | 'month' = line.expiry_precision === 'month' ? 'month' : 'day'
    const rawExpiry = typeof line.expiry_date === 'string' ? line.expiry_date.trim() : ''
    if (!rawExpiry) {
      push('EXPIRY_REQUIRED', 'Expiry date is required', 'expiryDate')
    } else if (precision === 'month') {
      // Import/OCR normalize month-only expiry to the month-end ISO date before
      // saving; accept an already-normalized ISO date so revalidation is idempotent.
      if (isIsoDate(rawExpiry)) {
        expiryIso = rawExpiry
      } else {
        try {
          expiryIso = normalizeExpiry(rawExpiry, 'month')
        } catch {
          push('INVALID_EXPIRY', `Expiry "${rawExpiry}" is not a valid month (YYYY-MM or MM/YYYY)`, 'expiryDate')
        }
      }
    } else if (!isIsoDate(rawExpiry)) {
      push('INVALID_EXPIRY', `Expiry "${rawExpiry}" is not a real date (YYYY-MM-DD)`, 'expiryDate')
    } else {
      expiryIso = rawExpiry
    }
    if (expiryIso) {
      if (expiryIso <= businessDateIso) {
        push('EXPIRY_NOT_FUTURE', `Expiry ${expiryIso} must be after the store business date ${businessDateIso}`, 'expiryDate', {
          expiryDate: expiryIso,
          businessDate: businessDateIso,
        })
      } else if (daysBetween(businessDateIso, expiryIso) <= 30) {
        warn('SHORT_EXPIRY', `Batch expires in ${daysBetween(businessDateIso, expiryIso)} day(s); review return terms before receiving`, 'expiryDate', {
          daysToExpiry: daysBetween(businessDateIso, expiryIso),
        })
      }
    }

    // Money inputs.
    const ptr = line.ptr_paise
    const mrp = line.mrp_paise
    const discount = line.discount_paise
    const rate = line.tax_rate_bp
    if (!Number.isInteger(ptr) || ptr < 0) push('INVALID_PTR', 'PTR must be a non-negative integer paise amount', 'ptrPaise', { value: ptr })
    if (!Number.isInteger(mrp) || mrp <= 0) push('INVALID_MRP', 'MRP per pack must be a positive integer paise amount', 'mrpPaise', { value: mrp })
    if (!Number.isInteger(discount) || discount < 0) push('INVALID_DISCOUNT', 'Line discount must be a non-negative integer paise amount', 'discountPaise', { value: discount })
    const gross = (Number.isInteger(ptr) && ptr >= 0 ? ptr : 0) * qtySafe
    if (Number.isInteger(discount) && discount > gross) {
      push('DISCOUNT_EXCEEDS_GROSS', `Line discount (${discount}) cannot exceed the line gross (${gross})`, 'discountPaise', { discountPaise: discount, grossPaise: gross })
    }
    if (!Number.isInteger(rate) || rate < 0 || rate > 10000) {
      push('INVALID_TAX_RATE', 'Tax rate must be an integer between 0 and 10000 basis points', 'taxRateBp', { value: rate })
    }
    if (product && Number.isInteger(ptr) && ptr >= 0 && Number.isInteger(mrp) && mrp > 0 && unitFactor >= 1) {
      const unitMrp = roundHalfUp(BigInt(mrp) * BigInt(unitFactor), BigInt(product.pack_size_base))
      if (ptr > unitMrp) {
        push('PTR_ABOVE_MRP', `PTR per ${resolvedUnitCode ?? 'unit'} (${ptr} paise) exceeds the derived MRP (${unitMrp} paise)`, 'ptrPaise', {
          ptrPaise: ptr,
          unitMrpPaise: unitMrp,
        })
      }
    }
    if (product && !productActive) {
      // PRODUCT_ARCHIVED already recorded above.
    }
    if (product) {
      const rule = getRuleForDate(db, storeId, product.id, businessDateIso)
      if (!rule) {
        warn('TAX_RULE_MISSING', `No effective tax rule for ${product.name} on ${businessDateIso}; using the line tax rate and HSN`, 'taxRateBp')
      }
    }

    // Purchase-order link (optional): checked here so a bad link blocks posting.
    if (line.purchase_order_line_id) {
      const po = lookupPoLine(db, storeId, line.purchase_order_line_id)
      if (!po) {
        push('PO_LINE_NOT_FOUND', 'Linked purchase-order line does not exist', 'purchaseOrderLineId', { purchaseOrderLineId: line.purchase_order_line_id })
      } else {
        if (po.order_supplier_id !== purchase.supplier_id) {
          push('PO_LINE_SUPPLIER_MISMATCH', 'Linked purchase-order line belongs to a different supplier', 'purchaseOrderLineId')
        }
        if (line.product_id && po.product_id !== line.product_id) {
          push('PO_LINE_PRODUCT_MISMATCH', 'Linked purchase-order line is for a different product', 'purchaseOrderLineId')
        }
        if (po.order_status !== 'placed' && po.order_status !== 'partial') {
          push('PO_NOT_OPEN', `Purchase order is ${po.order_status}; only placed or partial orders can receive stock`, 'purchaseOrderLineId', {
            orderStatus: po.order_status,
          })
        }
      }
    }

    // Store the evaluated base quantities and derived snapshots.
    line.product_name_text = product ? product.name : line.product_name_text
    line.unit_code = resolvedUnitCode ?? null
    line.unit_factor = unitFactor
    line.qty_base = qtySafe * unitFactor
    line.free_base = freeSafe * unitFactor
    line.accepted_base = acceptedSafe * unitFactor
    line.rejected_base = rejectedSafe * unitFactor
    line.short_base = shortSafe * unitFactor
    line.expiry_date = expiryIso
    line.expiry_precision = precision
    line.ptr_paise = Number.isInteger(ptr) ? ptr : 0
    line.mrp_paise = Number.isInteger(mrp) ? mrp : 0
    line.tax_rate_bp = Number.isInteger(rate) ? rate : 0
    grossByLine.set(line.id, gross)

    lineErrors.set(line.id, errors)
    lineWarnings.set(line.id, lineWarnList)
  })

  // --- pass 2: shipping allocation + tax/effective cost ---------------------
  const shipping = Number.isInteger(purchase.shipping_paise) && purchase.shipping_paise >= 0 ? purchase.shipping_paise : 0
  let shipWeights = evaluated.map((l) => Math.max(0, (grossByLine.get(l.id) ?? 0) - (Number.isInteger(l.discount_paise) && l.discount_paise > 0 ? l.discount_paise : 0)))
  if (shipWeights.reduce((a, b) => a + b, 0) === 0) shipWeights = evaluated.map((l) => Math.max(0, l.accepted_base))
  if (shipWeights.reduce((a, b) => a + b, 0) === 0) shipWeights = evaluated.map(() => 1)
  const shipShares = shipping > 0 ? allocateByWeights(shipping, shipWeights) : evaluated.map(() => 0)

  evaluated.forEach((line, index) => {
    const gross = grossByLine.get(line.id) ?? 0
    const discount = Number.isInteger(line.discount_paise) && line.discount_paise > 0 ? line.discount_paise : 0
    const taxable = Math.max(0, gross - discount)
    const rate = Number.isInteger(line.tax_rate_bp) ? line.tax_rate_bp : 0
    const tax = taxable > 0 && rate > 0 ? roundHalfUp(BigInt(taxable) * BigInt(rate), 10000n) : 0
    const lineTotal = taxable + tax
    // Accepted stock = accepted paid base + free base, but free scheme units are
    // received ONLY with an accepted paid receipt. If no paid unit is accepted,
    // the whole line (including free units) posts no stock. Rejected/short paid
    // units are documented on the line; a supplier return/credit note (claims
    // flow) is the later adjustment — the payable here stays the full computed
    // invoice total for the billed quantities.
    const acceptedPaidBase = Math.max(0, line.accepted_base)
    const acceptedStockBase = acceptedPaidBase > 0 ? acceptedPaidBase + Math.max(0, line.free_base) : 0
    const effective =
      acceptedStockBase > 0 ? roundHalfUp(BigInt(taxable + shipShares[index]) * 1_000_000n, BigInt(acceptedStockBase)) : 0
    line.taxable_paise = taxable
    line.tax_paise = tax
    line.line_total_paise = lineTotal
    line.computed_total_paise = lineTotal
    line.effective_unit_cost_micros = effective
    const warningsForLine = lineWarnings.get(line.id) ?? []
    if (acceptedPaidBase === 0) {
      warningsForLine.push({
        code: 'NO_ACCEPTED_STOCK',
        message: 'No paid units are accepted on this line; no lot or stock movement will be created at posting (free scheme units are not received without accepted paid units)',
        lineNo: index + 1,
        scope: 'line',
      })
    }
    lineWarnings.set(line.id, warningsForLine)
  })

  // --- header totals --------------------------------------------------------
  const header = {
    subtotalPaise: evaluated.reduce((sum, l) => sum + (grossByLine.get(l.id) ?? 0), 0),
    discountPaise: evaluated.reduce((sum, l) => sum + (Number.isInteger(l.discount_paise) && l.discount_paise > 0 ? l.discount_paise : 0), 0),
    taxablePaise: evaluated.reduce((sum, l) => sum + l.taxable_paise, 0),
    taxPaise: evaluated.reduce((sum, l) => sum + l.tax_paise, 0),
    shippingPaise: shipping,
    roundoffPaise: Number.isInteger(purchase.roundoff_paise) ? purchase.roundoff_paise : 0,
    totalPaise: 0,
  }
  header.totalPaise = header.taxablePaise + header.taxPaise + header.shippingPaise + header.roundoffPaise
  if (header.totalPaise < 0) {
    headerErrors.push({ code: 'INVALID_TOTAL', message: 'Computed purchase total cannot be negative', field: 'roundoffPaise', scope: 'header' })
  }
  if (purchase.declared_total_paise !== null && purchase.declared_total_paise !== undefined) {
    if (!Number.isInteger(purchase.declared_total_paise) || purchase.declared_total_paise < 0) {
      headerErrors.push({ code: 'INVALID_DECLARED_TOTAL', message: 'Declared total must be a non-negative integer paise amount', field: 'declaredTotalPaise', scope: 'header' })
    } else {
      const diff = purchase.declared_total_paise - header.totalPaise
      if (Math.abs(diff) > 1) {
        headerErrors.push({
          code: 'TOTAL_MISMATCH',
          message: `Declared bill total (${purchase.declared_total_paise} paise) differs from the computed total (${header.totalPaise} paise) by ${diff} paise; correct the lines/discount/shipping/round-off or the declared total`,
          field: 'declaredTotalPaise',
          scope: 'header',
          declaredTotalPaise: purchase.declared_total_paise,
          computedTotalPaise: header.totalPaise,
          differencePaise: diff,
        })
      } else if (diff !== 0) {
        // Never silently accept a 1-paise bill difference: record an audit
        // warning and persist it in purchases.reconciliation_note. The posted
        // payable remains the computed total.
        warnings.push({
          code: 'TOTAL_TOLERANCE_APPLIED',
          message: `Declared bill total (${purchase.declared_total_paise} paise) differs from the computed total (${header.totalPaise} paise) by ${diff} paise; accepted as a 1-paise rounding tolerance (TOTAL_TOLERANCE_APPLIED). The posted payable is the computed total.`,
          field: 'declaredTotalPaise',
          scope: 'header',
          declaredTotalPaise: purchase.declared_total_paise,
          computedTotalPaise: header.totalPaise,
          differencePaise: diff,
        })
      }
    }
  }

  // Flattened issues for easy client rendering (errors only; warnings separate).
  const flatErrors: ValidationIssue[] = [...headerErrors]
  for (const line of evaluated) for (const e of lineErrors.get(line.id) ?? []) flatErrors.push(e)
  const flatWarnings: ValidationIssue[] = [...warnings]
  for (const line of evaluated) for (const w of lineWarnings.get(line.id) ?? []) flatWarnings.push(w)

  return {
    lines: evaluated,
    lineErrors,
    lineWarnings,
    headerErrors,
    warnings: flatWarnings,
    header,
    valid: flatErrors.length === 0,
  }
}

function persistEvaluation(ctx: ServiceContext, purchase: PurchaseRow, ev: Evaluation): void {
  const db = ctx.db
  const now = ctx.now().toISOString()
  const lineStmt = db.prepare(
    `UPDATE purchase_lines SET product_name_text = ?, batch_no = ?, expiry_date = ?, expiry_precision = ?, unit_code = ?, unit_factor = ?,
       qty_base = ?, free_base = ?, accepted_base = ?, rejected_base = ?, short_base = ?, ptr_paise = ?, mrp_paise = ?, discount_paise = ?,
       tax_rate_bp = ?, hsn = ?, taxable_paise = ?, tax_paise = ?, line_total_paise = ?, computed_total_paise = ?,
       effective_unit_cost_micros = ?, validation_errors_json = ?, updated_at = ?
     WHERE id = ? AND purchase_id = ?`,
  )
  for (const line of ev.lines) {
    lineStmt.run(
      line.product_name_text, line.batch_no, line.expiry_date, line.expiry_precision, line.unit_code, line.unit_factor,
      line.qty_base, line.free_base, line.accepted_base, line.rejected_base, line.short_base, line.ptr_paise, line.mrp_paise, line.discount_paise,
      line.tax_rate_bp, line.hsn, line.taxable_paise, line.tax_paise, line.line_total_paise, line.computed_total_paise,
      line.effective_unit_cost_micros, toJson(ev.lineErrors.get(line.id) ?? []), now,
      line.id, purchase.id,
    )
  }
  const mismatch = ev.headerErrors.find((e) => e.code === 'TOTAL_MISMATCH')
  const tolerance = ev.warnings.find((w) => w.code === 'TOTAL_TOLERANCE_APPLIED')
  const note = mismatch ? String(mismatch.message) : tolerance ? String(tolerance.message) : null
  db.prepare(
    `UPDATE purchases SET invoice_no_normalized = ?, subtotal_paise = ?, discount_paise = ?, taxable_paise = ?, tax_paise = ?,
       shipping_paise = ?, roundoff_paise = ?, total_paise = ?, reconciliation_note = ?, updated_at = ?
     WHERE id = ? AND store_id = ?`,
  ).run(
    normalizeInvoiceNo(purchase.invoice_no) || null,
    ev.header.subtotalPaise, ev.header.discountPaise, ev.header.taxablePaise, ev.header.taxPaise,
    ev.header.shippingPaise, ev.header.roundoffPaise, ev.header.totalPaise, note, now,
    purchase.id, purchase.store_id,
  )
}

// ---------------------------------------------------------------------------
// Read models
// ---------------------------------------------------------------------------

interface DuplicateInfo {
  posted: Array<{ id: string; invoiceNo: string; invoiceDate: string; totalPaise: number; status: string; matchedOn: 'invoice' | 'fingerprint' }>
  drafts: Array<{ id: string; invoiceNo: string; invoiceDate: string; totalPaise: number; status: string; matchedOn: 'invoice' | 'fingerprint' }>
}

function findDuplicates(db: Db, purchase: PurchaseRow): DuplicateInfo {
  const norm = normalizeInvoiceNo(purchase.invoice_no)
  const fingerprint = purchase.source_fingerprint?.trim() || null
  const rows = db
    .prepare(
      `SELECT id, invoice_no, invoice_date, total_paise, status, source_fingerprint, invoice_no_normalized FROM purchases
       WHERE store_id = ? AND id <> ? AND status IN ('posted','draft') AND (
         (? <> '' AND supplier_id = ? AND invoice_no_normalized = ?) OR (? IS NOT NULL AND source_fingerprint = ?)
       )
       ORDER BY CASE status WHEN 'posted' THEN 0 ELSE 1 END, created_at ASC`,
    )
    .all(purchase.store_id, purchase.id, norm, purchase.supplier_id, norm, fingerprint, fingerprint) as Array<{
    id: string
    invoice_no: string
    invoice_date: string
    total_paise: number
    status: string
    source_fingerprint: string | null
    invoice_no_normalized: string | null
  }>
  const posted: DuplicateInfo['posted'] = []
  const drafts: DuplicateInfo['drafts'] = []
  for (const r of rows) {
    const matchedOn: 'invoice' | 'fingerprint' = norm !== '' && r.invoice_no_normalized === norm ? 'invoice' : 'fingerprint'
    const item = { id: r.id, invoiceNo: r.invoice_no, invoiceDate: r.invoice_date, totalPaise: r.total_paise, status: r.status, matchedOn }
    if (r.status === 'posted') posted.push(item)
    else drafts.push(item)
  }
  return { posted, drafts }
}

function buildPurchaseDetail(ctx: ServiceContext, purchaseId: string): Record<string, unknown> {
  const db = ctx.db
  const purchase = getPurchaseRow(db, ctx.actor.storeId, purchaseId)
  const lines = getPurchaseLines(db, purchase.id)
  const supplier = getSupplierRow(db, ctx.actor.storeId, purchase.supplier_id)
  const isDraft = purchase.status === 'draft'
  const businessDateIso = businessDate(ctx)
  const evaluation = isDraft ? evaluateDraft(db, ctx.actor.storeId, businessDateIso, purchase, lines) : null
  const outLines = lines.map((line, index) => {
    const errors = fromJson<ValidationIssue[]>(line.validation_errors_json, [])
    const warnings = evaluation?.lineWarnings.get(line.id) ?? []
    return {
      ...line,
      validationErrors: errors,
      warnings,
      lineNo: line.line_no,
      computed: {
        grossPaise: line.ptr_paise * line.qty_units,
        taxablePaise: line.taxable_paise,
        taxPaise: line.tax_paise,
        lineTotalPaise: line.line_total_paise,
        effectiveUnitCostMicros: line.effective_unit_cost_micros,
      },
      sourceEvidence: fromJson<unknown>(line.source_row_json, null),
    }
  })
  const headerErrors = evaluation?.headerErrors ?? []
  const warnings = evaluation?.warnings ?? []
  const duplicates = isDraft ? findDuplicates(db, purchase) : { posted: [], drafts: [] }
  const lots = db
    .prepare('SELECT id, purchase_id, supplier_id, batch_no, expiry_date, expiry_precision, mrp_paise, pack_size_base, rack, landed_cost_micros, received_base_qty, purchase_line_id FROM lots WHERE purchase_id = ? AND store_id = ? ORDER BY created_at, id')
    .all(purchase.id, purchase.store_id)
  const ledgerEntries = db
    .prepare('SELECT id, party_type, party_id, entry_type, doc_type, doc_id, doc_no, doc_date, amount_paise, description, created_at FROM ledger_entries WHERE store_id = ? AND party_type = ? AND party_id = ? AND (doc_id = ? OR doc_id IN (SELECT id FROM payments WHERE store_id = ? AND reference = ?)) ORDER BY created_at, id')
    .all(purchase.store_id, 'supplier', purchase.supplier_id, purchase.id, purchase.store_id, `purchase:${purchase.id}`)
  const payments = db
    .prepare('SELECT id, party_type, party_id, entry_id, amount_paise, mode, reference, status, business_date, created_at FROM payments WHERE store_id = ? AND reference = ? ORDER BY created_at, id')
    .all(purchase.store_id, `purchase:${purchase.id}`)
  const allocations = db
    .prepare(
      `SELECT a.id, a.payment_id, a.entry_id, a.amount_paise FROM allocations a
       JOIN payments p ON p.id = a.payment_id WHERE p.store_id = ? AND p.reference = ? ORDER BY a.created_at`,
    )
    .all(purchase.store_id, `purchase:${purchase.id}`)

  const header: ValidationIssue[] = isDraft ? headerErrors : []
  const flatErrors: ValidationIssue[] = []
  if (isDraft) {
    flatErrors.push(...header)
    for (const line of lines) for (const e of fromJson<ValidationIssue[]>(line.validation_errors_json, [])) flatErrors.push(e)
  }
  return {
    purchase: {
      ...purchase,
      supplier: supplier ? { id: supplier.id, code: supplier.code, name: supplier.name, active: Boolean(supplier.active) } : null,
    },
    lines: outLines,
    lots,
    ledgerEntries,
    payments,
    allocations,
    validation: {
      valid: isDraft ? flatErrors.length === 0 : true,
      headerErrors: header,
      lineErrors: lines.flatMap((l) => fromJson<ValidationIssue[]>(l.validation_errors_json, [])),
      errors: flatErrors,
      warnings,
      duplicates,
    },
    evaluation: evaluation
      ? {
          computed: {
            subtotalPaise: evaluation.header.subtotalPaise,
            discountPaise: evaluation.header.discountPaise,
            taxablePaise: evaluation.header.taxablePaise,
            taxPaise: evaluation.header.taxPaise,
            shippingPaise: evaluation.header.shippingPaise,
            roundoffPaise: evaluation.header.roundoffPaise,
            totalPaise: evaluation.header.totalPaise,
            acceptedBaseUnits: evaluation.lines.reduce((s, l) => s + l.accepted_base, 0),
            freeBaseUnits: evaluation.lines.reduce((s, l) => s + l.free_base, 0),
          },
        }
      : null,
  }
}

export function getPurchase(ctx: ServiceContext, id: string): Record<string, unknown> {
  assertPermission(ctx, 'purchase.read')
  return buildPurchaseDetail(ctx, id)
}

export function listPurchases(ctx: ServiceContext, query: PurchaseListQuery = {}): Record<string, unknown> {
  assertPermission(ctx, 'purchase.read')
  const db = ctx.db
  const where: string[] = ['p.store_id = ?']
  const params: unknown[] = [ctx.actor.storeId]
  if (query.status) {
    if (!['draft', 'posted', 'cancelled'].includes(query.status)) throw badRequest('INVALID_STATUS_FILTER', 'status must be draft, posted or cancelled')
    where.push('p.status = ?')
    params.push(query.status)
  }
  if (query.supplierId) {
    where.push('p.supplier_id = ?')
    params.push(query.supplierId)
  }
  if (query.from) {
    if (!isIsoDate(query.from)) throw badRequest('INVALID_DATE_FILTER', 'from must be a real ISO date')
    where.push('p.invoice_date >= ?')
    params.push(query.from)
  }
  if (query.to) {
    if (!isIsoDate(query.to)) throw badRequest('INVALID_DATE_FILTER', 'to must be a real ISO date')
    where.push('p.invoice_date <= ?')
    params.push(query.to)
  }
  if (query.q) {
    where.push('(p.invoice_no LIKE ? OR s.name LIKE ? OR s.code LIKE ?)')
    const like = `%${query.q}%`
    params.push(like, like, like)
  }
  const limit = Math.min(Math.max(Math.trunc(query.limit ?? 50), 1), 200)
  const offset = Math.max(Math.trunc(query.offset ?? 0), 0)
  const whereSql = where.join(' AND ')
  const total = (
    db
      .prepare(`SELECT COUNT(*) AS c FROM purchases p JOIN suppliers s ON s.id = p.supplier_id WHERE ${whereSql}`)
      .get(...(params as never[])) as { c: number }
  ).c
  const rows = db
    .prepare(
      `SELECT p.*, s.name AS supplier_name, s.code AS supplier_code,
              (SELECT COUNT(*) FROM purchase_lines pl WHERE pl.purchase_id = p.id) AS line_count,
              (SELECT COUNT(*) FROM purchase_lines pl WHERE pl.purchase_id = p.id AND pl.validation_errors_json <> '[]') AS invalid_line_count
       FROM purchases p JOIN suppliers s ON s.id = p.supplier_id
       WHERE ${whereSql} ORDER BY p.updated_at DESC, p.created_at DESC LIMIT ? OFFSET ?`,
    )
    .all(...(params as never[]), limit, offset) as Array<Record<string, unknown>>
  return { items: rows, total, limit, offset }
}

// ---------------------------------------------------------------------------
// Draft create / update / validate / cancel
// ---------------------------------------------------------------------------

function assertSelectableSupplierForNewPurchase(db: Db, storeId: string, supplierId: string): SupplierLite {
  const supplier = getSupplierRow(db, storeId, supplierId)
  if (!supplier) throw badRequest('SUPPLIER_NOT_FOUND', 'Select a supplier recorded in the supplier master', { supplierId })
  if (!supplier.active) {
    throw conflict('SUPPLIER_ARCHIVED', `Supplier ${supplier.name} (${supplier.code}) is archived. Reactivate it before receiving new purchases.`, { supplierId })
  }
  return supplier
}

export function createPurchaseDraft(ctx: ServiceContext, input: PurchaseDraftInput): Record<string, unknown> {
  assertCanManage(ctx)
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const now = ctx.now()
  const nowIso = now.toISOString()
  const lines = input.lines ?? []
  if (lines.length > 500) throw badRequest('TOO_MANY_LINES', 'A purchase draft may contain at most 500 lines')
  return withImmediate(db, () => {
    assertSelectableSupplierForNewPurchase(db, storeId, input.supplierId)
    if (!input.invoiceNo || input.invoiceNo.trim() === '') throw badRequest('INVOICE_NO_REQUIRED', 'Supplier invoice number is required')
    if (!isIsoDate(input.invoiceDate)) throw badRequest('INVALID_INVOICE_DATE', 'Invoice date must be a real date (YYYY-MM-DD)')
    const businessDateIso = businessDate(ctx)
    const prepared = prepareLineInserts(db, ctx, storeId, businessDateIso, lines, input.billDiscountPaise ?? 0, nowIso)
    const id = newId()
    const invoiceNo = input.invoiceNo.trim()
    db.prepare(
      `INSERT INTO purchases(id, store_id, supplier_id, invoice_no, invoice_no_normalized, invoice_date, status, source, source_scan_id, source_filename,
         source_fingerprint, notes, payment_mode, payment_amount_paise, subtotal_paise, discount_paise, taxable_paise, tax_paise, shipping_paise,
         roundoff_paise, total_paise, declared_total_paise, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, 0, ?, ?, 0, ?, ?, ?, ?)`,
    ).run(
      id, storeId, input.supplierId, invoiceNo, normalizeInvoiceNo(invoiceNo) || null, input.invoiceDate,
      input.source?.trim() || 'manual', input.sourceScanId?.trim() || null, input.sourceFilename?.trim() || null,
      input.sourceFingerprint?.trim() || null, input.notes?.trim() || null, input.paymentMode ?? 'credit',
      input.shippingPaise ?? 0, input.roundoffPaise ?? 0, input.declaredTotalPaise ?? null,
      ctx.actor.userId, nowIso, nowIso,
    )
    insertPurchaseLines(db, id, prepared)
    const purchase = getPurchaseRow(db, storeId, id)
    const ev = evaluateDraft(db, storeId, businessDateIso, purchase, getPurchaseLines(db, id))
    persistEvaluation(ctx, purchase, ev)
    writeAudit(db, {
      storeId,
      actorUserId: ctx.actor.userId,
      action: 'purchase.draft.created',
      entityType: 'purchase',
      entityId: id,
      after: { supplierId: input.supplierId, invoiceNo, invoiceDate: input.invoiceDate, lineCount: lines.length, valid: ev.valid },
      now,
    })
    return buildPurchaseDetail(ctx, id)
  })
}

export function updatePurchaseDraft(ctx: ServiceContext, id: string, input: PurchasePatchInput): Record<string, unknown> {
  assertCanManage(ctx)
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const now = ctx.now()
  const nowIso = now.toISOString()
  return withImmediate(db, () => {
    const purchase = getPurchaseRow(db, storeId, id)
    if (purchase.status !== 'draft') {
      throw conflict('PURCHASE_IMMUTABLE', `Purchase is ${purchase.status} and cannot be edited; create a linked correction instead`, {
        purchaseId: id,
        status: purchase.status,
      })
    }
    if (input.lines !== undefined) {
      if (input.lines.length > 500) throw badRequest('TOO_MANY_LINES', 'A purchase draft may contain at most 500 lines')
      if (input.billDiscountPaise !== undefined) {
        // Applied while re-preparing lines below; an explicit bill discount that
        // is absent resets to zero when lines are replaced.
      }
    } else if (input.billDiscountPaise !== undefined && input.billDiscountPaise !== 0) {
      throw badRequest('LINES_REQUIRED_FOR_BILL_DISCOUNT', 'Provide lines when changing the bill-level discount so it can be allocated across lines', {
        billDiscountPaise: input.billDiscountPaise,
      })
    }
    if (input.supplierId !== undefined && input.supplierId !== purchase.supplier_id) {
      assertSelectableSupplierForNewPurchase(db, storeId, input.supplierId)
    }
    const nextInvoiceNo = input.invoiceNo !== undefined ? input.invoiceNo.trim() : purchase.invoice_no
    if (nextInvoiceNo === '') throw badRequest('INVOICE_NO_REQUIRED', 'Supplier invoice number is required')
    const nextInvoiceDate = input.invoiceDate !== undefined ? input.invoiceDate : purchase.invoice_date
    if (!isIsoDate(nextInvoiceDate)) throw badRequest('INVALID_INVOICE_DATE', 'Invoice date must be a real date (YYYY-MM-DD)')

    const businessDateIso = businessDate(ctx)
    if (input.lines !== undefined) {
      const billDiscount = input.billDiscountPaise ?? 0
      const prepared = prepareLineInserts(db, ctx, storeId, businessDateIso, input.lines, billDiscount, nowIso)
      db.prepare('DELETE FROM purchase_lines WHERE purchase_id = ?').run(id)
      insertPurchaseLines(db, id, prepared)
    }
    db.prepare(
      `UPDATE purchases SET supplier_id = ?, invoice_no = ?, invoice_no_normalized = ?, invoice_date = ?, payment_mode = ?,
         source = ?, source_scan_id = ?, source_filename = ?, source_fingerprint = ?, notes = ?,
         declared_total_paise = ?, shipping_paise = ?, roundoff_paise = ?, updated_at = ?
       WHERE id = ? AND store_id = ?`,
    ).run(
      input.supplierId ?? purchase.supplier_id,
      nextInvoiceNo,
      normalizeInvoiceNo(nextInvoiceNo) || null,
      nextInvoiceDate,
      input.paymentMode ?? purchase.payment_mode,
      input.source !== undefined ? input.source?.trim() || 'manual' : purchase.source,
      input.sourceScanId !== undefined ? input.sourceScanId?.trim() || null : purchase.source_scan_id,
      input.sourceFilename !== undefined ? input.sourceFilename?.trim() || null : purchase.source_filename,
      input.sourceFingerprint !== undefined ? input.sourceFingerprint?.trim() || null : purchase.source_fingerprint,
      input.notes !== undefined ? input.notes?.trim() || null : purchase.notes,
      input.declaredTotalPaise !== undefined ? input.declaredTotalPaise : purchase.declared_total_paise,
      input.shippingPaise !== undefined ? input.shippingPaise : purchase.shipping_paise,
      input.roundoffPaise !== undefined ? input.roundoffPaise : purchase.roundoff_paise,
      nowIso,
      id,
      storeId,
    )
    const updated = getPurchaseRow(db, storeId, id)
    const ev = evaluateDraft(db, storeId, businessDateIso, updated, getPurchaseLines(db, id))
    persistEvaluation(ctx, updated, ev)
    writeAudit(db, {
      storeId,
      actorUserId: ctx.actor.userId,
      action: 'purchase.draft.updated',
      entityType: 'purchase',
      entityId: id,
      before: { invoiceNo: purchase.invoice_no, supplierId: purchase.supplier_id, totalPaise: purchase.total_paise },
      after: { invoiceNo: nextInvoiceNo, supplierId: input.supplierId ?? purchase.supplier_id, totalPaise: ev.header.totalPaise, valid: ev.valid },
      now,
    })
    return buildPurchaseDetail(ctx, id)
  })
}

export function validatePurchaseDraft(ctx: ServiceContext, id: string): Record<string, unknown> {
  assertCanManage(ctx)
  const db = ctx.db
  const storeId = ctx.actor.storeId
  return withImmediate(db, () => {
    const purchase = getPurchaseRow(db, storeId, id)
    if (purchase.status === 'draft') {
      const ev = evaluateDraft(db, storeId, businessDate(ctx), purchase, getPurchaseLines(db, id))
      persistEvaluation(ctx, purchase, ev)
      writeAudit(db, {
        storeId,
        actorUserId: ctx.actor.userId,
        action: 'purchase.draft.validated',
        entityType: 'purchase',
        entityId: id,
        after: { valid: ev.valid, errors: [...ev.headerErrors, ...ev.lines.flatMap((l) => ev.lineErrors.get(l.id) ?? [])].map((e) => e.code) },
        now: ctx.now(),
      })
    }
    return buildPurchaseDetail(ctx, id)
  })
}

export function cancelPurchase(ctx: ServiceContext, id: string): Record<string, unknown> {
  assertCanManage(ctx)
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const now = ctx.now()
  return withImmediate(db, () => {
    const purchase = getPurchaseRow(db, storeId, id)
    if (purchase.status === 'posted') {
      throw conflict('PURCHASE_IMMUTABLE', 'Posted purchases cannot be cancelled; use supplier returns/credit notes for reversal', { purchaseId: id })
    }
    if (purchase.status === 'cancelled') return buildPurchaseDetail(ctx, id)
    db.prepare("UPDATE purchases SET status = 'cancelled', updated_at = ? WHERE id = ? AND store_id = ?").run(now.toISOString(), id, storeId)
    writeAudit(db, {
      storeId,
      actorUserId: ctx.actor.userId,
      action: 'purchase.draft.cancelled',
      entityType: 'purchase',
      entityId: id,
      before: { status: purchase.status, invoiceNo: purchase.invoice_no },
      now,
    })
    return buildPurchaseDetail(ctx, id)
  })
}

// ---------------------------------------------------------------------------
// Posting
// ---------------------------------------------------------------------------

interface PostingTxInfo {
  purchase: PurchaseRow
  ev: Evaluation
}

export function postPurchase(ctx: ServiceContext, id: string, idempotencyKey: string | undefined): Record<string, unknown> {
  assertPermission(ctx, 'purchase.post')
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const now = ctx.now()
  const nowIso = now.toISOString()
  const key = idempotencyKey?.trim()
  if (!key) {
    throw badRequest('IDEMPOTENCY_KEY_REQUIRED', 'An idempotencyKey (body field or Idempotency-Key header) is required to post a purchase')
  }
  return withIdempotentOperation(
    db,
    { storeId, key, operationType: 'purchase.post', payload: { purchaseId: id }, now },
    () => {
      const businessDateIso = businessDate(ctx)
      const purchase = getPurchaseRow(db, storeId, id)
      if (purchase.status === 'posted') {
        throw conflict('PURCHASE_ALREADY_POSTED', 'This purchase has already been posted', { purchaseId: id, invoiceNo: purchase.invoice_no })
      }
      if (purchase.status !== 'draft') {
        throw conflict('PURCHASE_NOT_DRAFT', `Purchase is ${purchase.status} and cannot be posted`, { purchaseId: id, status: purchase.status })
      }
      // Re-check the supplier: a draft saved before archiving must not post.
      const supplier = getSupplierRow(db, storeId, purchase.supplier_id)
      if (!supplier) throw badRequest('SUPPLIER_NOT_FOUND', 'The supplier on this purchase no longer exists', { supplierId: purchase.supplier_id })
      if (!supplier.active) {
        throw conflict('SUPPLIER_ARCHIVED', `Supplier ${supplier.name} (${supplier.code}) is archived. Reactivate it before posting this purchase.`, {
          supplierId: purchase.supplier_id,
        })
      }

      // 1. Revalidate inside the posting transaction. Nothing is written when
      //    validation fails (the whole transaction rolls back).
      const ev = evaluateDraft(db, storeId, businessDateIso, purchase, getPurchaseLines(db, id))
      if (!ev.valid) {
        const errors: ValidationIssue[] = [...ev.headerErrors]
        for (const line of ev.lines) for (const e of ev.lineErrors.get(line.id) ?? []) errors.push(e)
        throw badRequest('PURCHASE_INVALID', 'Purchase has validation errors and cannot be posted. Fix the flagged lines and validate again.', {
          errors,
          headerErrors: ev.headerErrors,
          lineErrors: errors.filter((e) => e.scope === 'line'),
        })
      }

      // 2. Duplicate prevention (invoice identity + source content fingerprint).
      const norm = normalizeInvoiceNo(purchase.invoice_no)
      const fingerprint = purchase.source_fingerprint?.trim() || null
      const duplicate = db
        .prepare(
          `SELECT id, invoice_no, invoice_date, total_paise, source_fingerprint, invoice_no_normalized FROM purchases
           WHERE store_id = ? AND id <> ? AND status = 'posted' AND (
             (? <> '' AND supplier_id = ? AND invoice_no_normalized = ?) OR (? IS NOT NULL AND source_fingerprint = ?)
           ) ORDER BY created_at ASC LIMIT 1`,
        )
        .get(storeId, id, norm, purchase.supplier_id, norm, fingerprint, fingerprint) as
        | { id: string; invoice_no: string; invoice_date: string; total_paise: number; source_fingerprint: string | null; invoice_no_normalized: string | null }
        | undefined
      if (duplicate) {
        const matchedOn = norm !== '' && duplicate.invoice_no_normalized === norm ? 'invoice' : 'fingerprint'
        throw conflict('DUPLICATE_PURCHASE', 'This supplier invoice has already been posted; re-uploading or renaming the file cannot create duplicate stock', {
          matchedOn,
          duplicateOf: duplicate.id,
          existingInvoiceNo: duplicate.invoice_no,
          existingInvoiceDate: duplicate.invoice_date,
          existingTotalPaise: duplicate.total_paise,
        })
      }

      // 2b. A cash purchase settles from the drawer, so it must belong to the
      //     store's open shift. Finance computes a shift's expected cash strictly
      //     from `cash_movements.shift_id`; allowing a cash purchase without an
      //     open shift would write an orphan outflow (shift_id NULL) that no
      //     shift reconciles, producing a false variance at close. Use the same
      //     NO_OPEN_SHIFT contract as sales/finance and attach both the payment
      //     and the cash movement to this exact shift for the whole transaction.
      let cashShiftId = ''
      if (purchase.payment_mode === 'cash' && ev.header.totalPaise > 0) {
        const openShift = db
          .prepare("SELECT id FROM shifts WHERE store_id = ? AND status = 'open' ORDER BY opened_at DESC, opened_at LIMIT 1")
          .get(storeId) as { id: string } | undefined
        if (!openShift) {
          throw conflict('NO_OPEN_SHIFT', 'Open a cash shift before posting a cash purchase', {
            paymentMode: 'cash',
            totalPaise: ev.header.totalPaise,
          })
        }
        cashShiftId = openShift.id
      }

      // 3. Persist recalculated lines/totals (inside this transaction).
      persistEvaluation(ctx, purchase, ev)

      // 4. Lots + saleable receipt movements for physically accepted stock.
      const movementGroupId = newId()
      const createdLots: Array<{ id: string; lineNo: number; batchNo: string; qtyBase: number; costMicros: number }> = []
      const lotByLine = new Map<string, string>()
      for (const line of ev.lines) {
        // Accepted physical stock = accepted paid base + free base, but free
        // scheme units are received only when at least one paid unit is accepted
        // (accepted_base > 0). A fully-rejected paid line posts no stock at all,
        // including its free units; the payable stays the full computed bill.
        const acceptedStockBase = line.accepted_base > 0 ? line.accepted_base + line.free_base : 0
        if (!line.product_id || acceptedStockBase <= 0) continue
        const product = getProductLite(db, storeId, line.product_id)
        if (!product) throw badRequest('PRODUCT_NOT_FOUND', 'A purchase line references a missing product', { lineId: line.id })
        if (!line.batch_no || !line.expiry_date) throw badRequest('PURCHASE_INVALID', 'Accepted stock requires a batch number and expiry date', { lineId: line.id })
        if (!Number.isInteger(line.effective_unit_cost_micros) || line.effective_unit_cost_micros < 0) {
          throw badRequest('INVALID_COST', 'Effective unit cost is invalid', { lineId: line.id })
        }
        const lot = createLot(db, {
          storeId,
          productId: product.id,
          supplierId: purchase.supplier_id,
          purchaseId: purchase.id,
          purchaseLineId: line.id,
          batchNo: line.batch_no,
          expiryDate: line.expiry_date,
          expiryPrecision: line.expiry_precision,
          mrpPaise: line.mrp_paise,
          packSizeBase: product.pack_size_base,
          rack: product.default_rack,
          landedCostMicros: line.effective_unit_cost_micros,
          receivedBaseQty: acceptedStockBase,
          createdBy: ctx.actor.userId,
          now,
        })
        appendStockMovement(db, {
          storeId,
          lotId: lot.id,
          productId: product.id,
          movementGroupId,
          type: 'purchase_receipt',
          state: 'saleable',
          qtyDelta: acceptedStockBase,
          sourceType: 'purchase',
          sourceId: purchase.id,
          reason: `Purchase ${purchase.invoice_no} line ${line.line_no} (batch ${line.batch_no})`,
          actorUserId: ctx.actor.userId,
          businessDate: businessDateIso,
          now,
        })
        lotByLine.set(line.id, lot.id)
        createdLots.push({ id: lot.id, lineNo: line.line_no, batchNo: line.batch_no, qtyBase: acceptedStockBase, costMicros: line.effective_unit_cost_micros })
      }

      // 5. Supplier ledger: purchase +total (credit) or purchase + payment +
      //    allocation netting to zero (cash). No supplier returns/credits here.
      const total = ev.header.totalPaise
      const purchaseEntryId = newId()
      db.prepare(
        `INSERT INTO ledger_entries(id, store_id, party_type, party_id, entry_type, doc_type, doc_id, doc_no, doc_date, amount_paise, description, created_by, created_at)
         VALUES (?, ?, 'supplier', ?, 'purchase', 'purchase', ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        purchaseEntryId, storeId, purchase.supplier_id, purchase.id, purchase.invoice_no, purchase.invoice_date, total,
        `Purchase ${purchase.invoice_no} from ${supplier.name}`, ctx.actor.userId, nowIso,
      )
      let paymentId: string | null = null
      if (purchase.payment_mode === 'cash' && total > 0) {
        // cashShiftId was required above; every cash artefact (payment + cash
        // movement) is bound to that open shift so shift expected-cash includes it.
        if (!cashShiftId) throw conflict('NO_OPEN_SHIFT', 'Open a cash shift before posting a cash purchase')
        paymentId = newId()
        const paymentEntryId = newId()
        db.prepare(
          `INSERT INTO ledger_entries(id, store_id, party_type, party_id, entry_type, doc_type, doc_id, doc_no, doc_date, amount_paise, description, created_by, created_at)
           VALUES (?, ?, 'supplier', ?, 'payment', 'payment', ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          paymentEntryId, storeId, purchase.supplier_id, paymentId, `CASH-${paymentId.slice(0, 8).toUpperCase()}`, businessDateIso, -total,
          `Cash purchase payment for ${purchase.invoice_no}`, ctx.actor.userId, nowIso,
        )
        db.prepare(
          `INSERT INTO payments(id, store_id, party_type, party_id, entry_id, amount_paise, mode, reference, status, business_date, shift_id, created_by, created_at)
           VALUES (?, ?, 'supplier', ?, ?, ?, 'cash', ?, 'confirmed', ?, ?, ?, ?)`,
        ).run(paymentId, storeId, purchase.supplier_id, paymentEntryId, total, `purchase:${purchase.id}`, businessDateIso, cashShiftId, ctx.actor.userId, nowIso)
        db.prepare('INSERT INTO allocations(id, payment_id, entry_id, amount_paise, created_at) VALUES (?, ?, ?, ?, ?)').run(
          newId(), paymentId, purchaseEntryId, total, nowIso,
        )
        db.prepare(
          `INSERT INTO cash_movements(id, store_id, shift_id, type, amount_paise, reference_type, reference_id, note, created_by, created_at, business_date)
           VALUES (?, ?, ?, 'supplier_payment', ?, 'purchase', ?, ?, ?, ?, ?)`,
        ).run(newId(), storeId, cashShiftId, -total, purchase.id, `Cash purchase ${purchase.invoice_no}`, ctx.actor.userId, nowIso, businessDateIso)
      }

      // 6. Update linked purchase-order lines/status (optional).
      const touchedOrderIds = new Set<string>()
      for (const line of ev.lines) {
        // PO lines track ordered *paid* base quantity; free scheme units are
        // received into stock but do not count towards ordered receipt.
        if (!line.purchase_order_line_id || line.accepted_base <= 0) continue
        const po = lookupPoLine(db, storeId, line.purchase_order_line_id)
        if (!po || (po.order_status !== 'placed' && po.order_status !== 'partial')) continue
        db.prepare('UPDATE purchase_order_lines SET received_base_qty = received_base_qty + ? WHERE id = ?').run(line.accepted_base, po.id)
        touchedOrderIds.add(po.order_id)
      }
      for (const orderId of touchedOrderIds) {
        const order = db.prepare('SELECT id, status FROM purchase_orders WHERE id = ? AND store_id = ?').get(orderId, storeId) as { id: string; status: string } | undefined
        if (!order) continue
        const lines = db.prepare('SELECT qty_base, received_base_qty FROM purchase_order_lines WHERE order_id = ?').all(orderId) as Array<{ qty_base: number; received_base_qty: number }>
        const anyReceived = lines.some((l) => l.received_base_qty > 0)
        const allReceived = lines.length > 0 && lines.every((l) => l.received_base_qty >= l.qty_base)
        const nextStatus = allReceived ? 'received' : anyReceived ? 'partial' : order.status
        if (nextStatus !== order.status) {
          db.prepare('UPDATE purchase_orders SET status = ?, updated_at = ? WHERE id = ?').run(nextStatus, nowIso, orderId)
        }
      }

      // 7. Mark posted. The partial unique indexes on posted invoice +
      //    fingerprint are the final backstop; a race manifests as a unique
      //    constraint error, which is mapped to DUPLICATE_PURCHASE below.
      try {
        db.prepare(
          `UPDATE purchases SET status = 'posted', invoice_no_normalized = ?, subtotal_paise = ?, discount_paise = ?, taxable_paise = ?, tax_paise = ?,
             shipping_paise = ?, roundoff_paise = ?, total_paise = ?, payment_amount_paise = ?, posted_by = ?, posted_at = ?, updated_at = ?
           WHERE id = ? AND store_id = ? AND status = 'draft'`,
        ).run(
          norm || null, ev.header.subtotalPaise, ev.header.discountPaise, ev.header.taxablePaise, ev.header.taxPaise,
          ev.header.shippingPaise, ev.header.roundoffPaise, ev.header.totalPaise, purchase.payment_mode === 'cash' ? total : 0,
          ctx.actor.userId, nowIso, nowIso, id, storeId,
        )
      } catch (error) {
        const msg = String((error as Error)?.message ?? error)
        if (/UNIQUE constraint failed.*purchases/i.test(msg)) {
          throw conflict('DUPLICATE_PURCHASE', 'This supplier invoice or source document has already been posted', { invoiceNo: purchase.invoice_no })
        }
        throw error
      }

      writeAudit(db, {
        storeId,
        actorUserId: ctx.actor.userId,
        action: 'purchase.posted',
        entityType: 'purchase',
        entityId: id,
        after: {
          supplierId: purchase.supplier_id,
          invoiceNo: purchase.invoice_no,
          invoiceDate: purchase.invoice_date,
          paymentMode: purchase.payment_mode,
          totals: ev.header,
          lots: createdLots,
          purchaseOrderIds: [...touchedOrderIds],
          paymentId,
        },
        now,
      })

      return buildPurchaseDetail(ctx, id)
    },
  )
}

// ---------------------------------------------------------------------------
// Purchase deal history / effective cost comparison (PUR-05)
// ---------------------------------------------------------------------------

export interface PurchaseHistoryQuery {
  limit?: number
  supplierId?: string
  ptrPaise?: number
  qtyUnits?: number
  freeUnits?: number
  discountPaise?: number
  unitCode?: string
}

/**
 * Read-only deal history for a product: previous accepted deals with paid/free
 * quantities, discounts, landed/effective cost per base unit and the supplier
 * + pack snapshots. Optional current-deal parameters produce an effective cost
 * comparison against the latest deal (overall and for the same supplier),
 * warning on a pack mismatch or higher effective cost. Historic prices are
 * never rewritten.
 */
export function getProductPurchaseHistory(ctx: ServiceContext, productId: string, query: PurchaseHistoryQuery = {}): Record<string, unknown> {
  assertPermission(ctx, 'purchase.read')
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const product = getProductLite(db, storeId, productId)
  if (!product) throw notFound('Product')
  const limit = Math.min(Math.max(Math.trunc(query.limit ?? 25), 1), 100)
  const params: unknown[] = [storeId, product.id]
  let supplierFilter = ''
  if (query.supplierId) {
    supplierFilter = ' AND p.supplier_id = ?'
    params.push(query.supplierId)
  }
  const rows = db
    .prepare(
      `SELECT pl.id AS line_id, pl.purchase_id, p.invoice_no, p.invoice_date, p.posted_at, p.source,
              p.supplier_id, s.code AS supplier_code, s.name AS supplier_name,
              pl.batch_no, pl.expiry_date, pl.expiry_precision, pl.accepted_units, pl.accepted_base, pl.free_units, pl.free_base,
              pl.qty_units, pl.qty_base, pl.unit_code, pl.unit_factor, pl.ptr_paise, pl.mrp_paise, pl.discount_paise,
              pl.tax_rate_bp, pl.taxable_paise, pl.tax_paise, pl.line_total_paise, pl.effective_unit_cost_micros,
              pl.product_name_text, pl.hsn
       FROM purchase_lines pl JOIN purchases p ON p.id = pl.purchase_id JOIN suppliers s ON s.id = p.supplier_id
       WHERE p.store_id = ? AND pl.product_id = ? AND p.status = 'posted'${supplierFilter}
       ORDER BY p.invoice_date DESC, p.posted_at DESC, p.rowid DESC, pl.line_no ASC LIMIT ?`,
    )
    .all(...(params as never[]), limit) as Array<Record<string, unknown>>
  const history: Array<Record<string, unknown>> = rows.map((r) => ({
    ...r,
    effectiveCostPaisePerBase: Math.round(Number(r.effective_unit_cost_micros ?? 0) / 1_000_000),
    effectiveCostMicrosPerBase: Number(r.effective_unit_cost_micros ?? 0),
    paidPlusFreeUnits: Number(r.qty_units ?? 0) + Number(r.free_units ?? 0),
  }))
  // Latest overall + latest per supplier (rows are newest first).
  const latestAny = history[0] ?? null
  const latestBySupplier = new Map<string, Record<string, unknown>>()
  for (const h of history) {
    const sid = String(h.supplier_id)
    if (!latestBySupplier.has(sid)) latestBySupplier.set(sid, h)
  }
  const warnings: Array<{ code: string; message: string; [key: string]: unknown }> = []
  let comparison: Record<string, unknown> | null = null
  if (query.ptrPaise !== undefined && query.qtyUnits !== undefined) {
    const ptr = query.ptrPaise
    const qty = query.qtyUnits
    const free = query.freeUnits ?? 0
    const discount = query.discountPaise ?? 0
    if (!Number.isInteger(ptr) || ptr < 0) throw badRequest('INVALID_PTR', 'ptrPaise must be a non-negative integer')
    if (!Number.isInteger(qty) || qty < 1) throw badRequest('INVALID_QTY', 'qtyUnits must be a positive integer')
    if (!Number.isInteger(free) || free < 0) throw badRequest('INVALID_FREE_QTY', 'freeUnits must be a non-negative integer')
    if (!Number.isInteger(discount) || discount < 0) throw badRequest('INVALID_DISCOUNT', 'discountPaise must be a non-negative integer')
    const units = getProductUnits(db, product.id)
    const requestedUnitCode = query.unitCode ?? units.find((u) => u.is_default_purchase === 1)?.code ?? units.find((u) => u.factor_to_base === 1)?.code ?? units[0]?.code ?? 'unit'
    const unit = units.find((u) => u.code === requestedUnitCode)
    const factor = unit?.factor_to_base ?? 1
    const taxable = Math.max(0, ptr * qty - discount)
    const denom = (qty + free) * factor
    const currentMicros = denom > 0 ? roundHalfUp(BigInt(taxable) * 1_000_000n, BigInt(denom)) : 0

    const baselines: Array<{ key: 'lastAny' | 'lastSupplier'; deal: Record<string, unknown> | null }> = [{ key: 'lastAny', deal: latestAny }]
    if (query.supplierId) baselines.push({ key: 'lastSupplier', deal: latestBySupplier.get(query.supplierId) ?? null })

    const compared: Array<Record<string, any>> = baselines.map(({ key, deal }) => {
      if (!deal) return { key, baseline: null }
      const baseMicros = Number(deal.effective_unit_cost_micros ?? 0)
      const deltaMicros = currentMicros - baseMicros
      const deltaPercentBp = baseMicros > 0 ? roundHalfUp(BigInt(deltaMicros) * 10000n, BigInt(baseMicros)) : null
      return {
        key,
        baseline: {
          purchaseId: deal.purchase_id,
          invoiceNo: deal.invoice_no,
          invoiceDate: deal.invoice_date,
          supplierId: deal.supplier_id,
          supplierName: deal.supplier_name,
          unitCode: deal.unit_code,
          effectiveUnitCostMicros: baseMicros,
          effectiveCostPaisePerBase: deal.effectiveCostPaisePerBase,
        },
        currentEffectiveUnitCostMicros: currentMicros,
        currentEffectiveCostPaisePerBase: Math.round(currentMicros / 1_000_000),
        deltaMicros,
        deltaPercentBp,
        higherThanBaseline: deltaMicros > 0,
        packMismatch: String(deal.unit_code ?? '') !== requestedUnitCode,
        comparable: String(deal.unit_code ?? '') === requestedUnitCode,
      }
    })
    comparison = {
      current: { ptrPaise: ptr, qtyUnits: qty, freeUnits: free, discountPaise: discount, unitCode: requestedUnitCode, unitFactor: factor, effectiveUnitCostMicros: currentMicros },
      baselines: compared,
    }
    for (const b of compared) {
      if (b.baseline && b.packMismatch) {
        warnings.push({
          code: 'PACK_MISMATCH',
          message: `Pack mismatch: the previous deal used "${b.baseline.unitCode}" but this deal uses "${requestedUnitCode}". Compare per-base costs with care.`,
          baselineKey: b.key,
          previousUnitCode: b.baseline.unitCode,
          unitCode: requestedUnitCode,
        })
      }
      if (b.baseline && b.higherThanBaseline) {
        warnings.push({
          code: 'HIGHER_EFFECTIVE_COST',
          message: `Effective cost is higher than the previous deal${b.baseline.invoiceNo ? ` (${b.baseline.invoiceNo})` : ''} by ${b.deltaMicros} micros/base`,
          baselineKey: b.key,
          previousEffectiveUnitCostMicros: b.baseline.effectiveUnitCostMicros,
          effectiveUnitCostMicros: currentMicros,
          deltaMicros: b.deltaMicros,
          deltaPercentBp: b.deltaPercentBp,
        })
      }
    }
  }
  return {
    product: { id: product.id, skuCode: product.sku_code, name: product.name, packSizeBase: product.pack_size_base, defaultRack: product.default_rack },
    history,
    latestAny,
    latestBySupplier: [...latestBySupplier.values()],
    comparison,
    warnings,
    costBasis: 'effectiveUnitCostMicros = round((lineTaxable + allocatedShipping) * 1e6 / (acceptedBase + freeBase)); input GST excluded',
  }
}

// ---------------------------------------------------------------------------
// CSV / XLSX import preview (PUR-03). Appended below.
// ---------------------------------------------------------------------------

export interface ImportPreviewInput {
  supplierId?: string | null
  filename: string
  contentBase64: string
  mapping?: Record<string, string> | null
  saveTemplate?: boolean
  invoiceNo?: string | null
  invoiceDate?: string | null
  declaredTotalPaise?: number | null
  paymentMode?: 'credit' | 'cash'
  shippingPaise?: number
  roundoffPaise?: number
  notes?: string | null
}

export type ImportOutcome = 'matched' | 'ambiguous' | 'unmatched' | 'error'

export interface ImportPreviewResult {
  filename: string
  format: 'csv' | 'xlsx'
  contentHash: string
  supplier: { id: string; code: string; name: string; active: boolean } | null
  header: { invoiceNo: string | null; invoiceDate: string | null; declaredTotalPaise: number | null; supplierName: string | null }
  columns: Record<string, string>
  mappingSource: 'request' | 'supplier-template' | 'auto-detect'
  rows: Array<{
    rowNo: number
    sheetRow: number
    outcome: ImportOutcome
    productId: string | null
    productText: string | null
    matchedBy: string | null
    candidates: Array<{ productId: string; name: string; skuCode: string }>
    issues: ValidationIssue[]
    raw: Record<string, unknown>
    line: PurchaseLineInput | null
  }>
  issues: ValidationIssue[]
  counts: { total: number; matched: number; ambiguous: number; unmatched: number; error: number; blocked: number }
  duplicates: { posted: Array<{ id: string; invoiceNo: string; invoiceDate: string }>; drafts: Array<{ id: string; invoiceNo: string; invoiceDate: string }> }
  suggestedDraft: PurchaseDraftInput | null
  canImport: boolean
  noPosting: true
}

const IMPORT_COLUMN_ALIASES: Record<string, string[]> = {
  product: ['product', 'productname', 'item', 'itemname', 'description', 'particulars', 'medicine', 'productdescription', 'name', 'productnameandpack'],
  supplierCode: ['suppliercode', 'supplieritemcode', 'itemcode', 'code', 'sku', 'skucode', 'ourcode', 'productcode', 'supcode'],
  batchNo: ['batch', 'batchno', 'batch#', 'batchnumber', 'bno', 'bno.', 'batchcode', 'batchno.'],
  expiryDate: ['expiry', 'expirydate', 'exp', 'expdate', 'exp.', 'expirymonth', 'expdate(mm/yy)', 'expiry(mm/yy)', 'expiry(mm/yyyy)'],
  qtyUnits: ['qty', 'quantity', 'billedqty', 'billed', 'qtyunits', 'qtypaid', 'paidqty', 'billqty', 'purchaseqty', 'units', 'billedqtyunits'],
  freeUnits: ['free', 'freeqty', 'freeunits', 'foc', 'scheme', 'freeofcost', 'bonus', 'freeqtyunits'],
  ptrPaise: ['ptr', 'ptrpaise', 'rate', 'purchaserate', 'prate', 'unitprice', 'purchaseptr', 'ptr(rs)', 'ptrrs', 'ptr(₹)', 'purchaseprice', 'ptrperunit'],
  mrpPaise: ['mrp', 'mrppaise', 'mrp(rs)', 'mrp.rs', 'mrpvalue', 'mrp(₹)', 'mrprupees'],
  taxRateBp: ['tax', 'taxrate', 'gst', 'gst%', 'tax%', 'gstrate', 'taxpercent', 'gstpercent', 'taxrate%', 'gst%age', 'taxrate%', 'gstrate%'],
  hsn: ['hsn', 'hsncode', 'hsnsac', 'hsn/sac', 'hsnno'],
  discountPaise: ['discount', 'disc', 'discountpaise', 'discountamount', 'discountrs', 'discount(rs)', 'linediscount'],
  lineTotalPaise: ['total', 'linetotal', 'amount', 'netamount', 'lineamount', 'value', 'linetotal(rs)', 'amount(rs)', 'totalamount'],
  unitCode: ['unit', 'unitcode', 'pack', 'packunit', 'purchaseunit'],
}

function normalizeHeaderLabel(raw: unknown): string {
  return String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
}

const CANONICAL_BY_ALIAS: Record<string, string> = (() => {
  const out: Record<string, string> = {}
  for (const [canonical, aliases] of Object.entries(IMPORT_COLUMN_ALIASES)) {
    for (const a of aliases) out[normalizeHeaderLabel(a)] = canonical
  }
  return out
})()

const REQUIRED_IMPORT_COLUMNS = ['product', 'batchNo', 'expiryDate', 'qtyUnits', 'ptrPaise', 'mrpPaise'] as const

function canonicalForHeader(header: string): string | undefined {
  const norm = normalizeHeaderLabel(header)
  if (!norm) return undefined
  if (CANONICAL_BY_ALIAS[norm]) return CANONICAL_BY_ALIAS[norm]
  // Tolerate decorated headers such as "PTR (Rs.)" or "GST %".
  for (const [alias, canonical] of Object.entries(CANONICAL_BY_ALIAS)) {
    if (alias.length >= 3 && (norm === alias || norm.startsWith(alias) || norm.endsWith(alias))) return canonical
  }
  return undefined
}

export function parseDateFlexible(raw: unknown): string | null {
  const text = String(raw ?? '').trim()
  if (!text) return null
  if (isIsoDate(text)) return text
  let m = /^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4})$/.exec(text)
  if (m) {
    const day = Number(m[1])
    const month = Number(m[2])
    const year = Number(m[3])
    const iso = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
    return isIsoDate(iso) ? iso : null
  }
  m = /^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2})$/.exec(text)
  if (m) {
    const day = Number(m[1])
    const month = Number(m[2])
    const year = 2000 + Number(m[3])
    const iso = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
    return isIsoDate(iso) ? iso : null
  }
  return null
}

export function parseExpiryFlexible(raw: unknown): { expiryDate: string; expiryPrecision: 'day' | 'month' } | null {
  const text = String(raw ?? '').trim()
  if (!text) return null
  // Month-only: YYYY-MM, MM/YYYY or MM-YYYY (conservatively the month end).
  if (/^\d{4}-\d{2}$/.test(text) || /^\d{1,2}[\/\-]\d{4}$/.test(text)) {
    try {
      return { expiryDate: normalizeExpiry(text.replace('-', '/'), 'month'), expiryPrecision: 'month' }
    } catch {
      return null
    }
  }
  const iso = parseDateFlexible(text)
  return iso ? { expiryDate: iso, expiryPrecision: 'day' } : null
}

export function parseMoneyToPaise(raw: unknown): number | null {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return null
    return Math.round(raw * 100)
  }
  const text = String(raw ?? '').trim()
  if (!text) return null
  try {
    return parseRupeesToPaise(text.replace(/₹|rs\.?/gi, '').replace(/\s/g, ''))
  } catch {
    return null
  }
}

export function parseTaxRateToBp(raw: unknown): number | null {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return null
    return Math.round(raw <= 1 ? raw * 10000 : raw * 100)
  }
  const text = String(raw ?? '').trim().replace(/%/g, '')
  if (!text) return null
  const n = Number(text.replace(/\s/g, ''))
  if (!Number.isFinite(n) || n < 0) return null
  const bp = Math.round(text.includes('.') && n <= 1 ? n * 10000 : n * 100)
  return Number.isInteger(bp) && bp >= 0 && bp <= 10000 ? bp : null
}

export function parseQty(raw: unknown): number | null {
  if (typeof raw === 'number') return Number.isInteger(raw) ? raw : null
  const text = String(raw ?? '').trim().replace(/,/g, '')
  if (text === '') return null
  const n = Number(text)
  return Number.isFinite(n) && Number.isInteger(n) ? n : null
}

function parseText(raw: unknown): string | null {
  const text = String(raw ?? '').trim()
  return text === '' ? null : text
}

interface ParsedSheet {
  rows: unknown[][]
  format: 'csv' | 'xlsx'
}

function readImportSheet(filename: string, bytes: Buffer): ParsedSheet {
  const lower = filename.toLowerCase()
  const format: 'csv' | 'xlsx' = lower.endsWith('.xlsx') || lower.endsWith('.xls') ? 'xlsx' : lower.endsWith('.csv') || lower.endsWith('.txt') ? 'csv' : (() => {
    throw unprocessable('UNSUPPORTED_IMPORT_FORMAT', 'Only CSV and XLSX/.XLS supplier invoice files are supported')
  })()
  if (bytes.length === 0) throw unprocessable('MALFORMED_IMPORT_FILE', 'The selected file is empty')
  if (bytes.length > 5 * 1024 * 1024) {
    throw unprocessable('IMPORT_TOO_LARGE', 'Import files are limited to 5 MB (50 MB is too large to preview safely without a split)')
  }
  try {
    let workbook: XLSX.WorkBook
    if (format === 'csv') {
      let text = bytes.toString('utf8')
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
      if (text.trim() === '') throw new Error('empty CSV')
      workbook = XLSX.read(text, { type: 'string', raw: true, dense: false })
    } else {
      workbook = XLSX.read(bytes, { type: 'buffer', raw: true })
    }
    const sheetName = workbook.SheetNames[0]
    if (!sheetName) throw new Error('no sheets')
    const sheet = workbook.Sheets[sheetName]
    if (!sheet) throw new Error('empty sheet')
    const rows = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, raw: true, defval: '', blankrows: true })
    if (rows.length === 0) throw new Error('empty sheet')
    return { rows, format }
  } catch (error) {
    if ((error as { code?: string })?.code && String((error as { code?: string }).code).startsWith('MALFORMED')) throw error
    throw unprocessable('MALFORMED_IMPORT_FILE', 'The file could not be read as CSV/XLSX. Check that it is a valid, uncorrupted supplier invoice file and try again.', {
      filename,
      reason: String((error as Error)?.message ?? error).slice(0, 200),
    })
  }
}

function detectSheetMeta(rows: unknown[][], headerRowIndex: number): { invoiceNo: string | null; invoiceDate: string | null; declaredTotalPaise: number | null; supplierName: string | null } {
  const out = { invoiceNo: null as string | null, invoiceDate: null as string | null, declaredTotalPaise: null as number | null, supplierName: null as string | null }
  const metaAliases: Array<{ field: 'invoiceNo' | 'invoiceDate' | 'declaredTotalPaise' | 'supplierName'; labels: string[] }> = [
    { field: 'invoiceNo', labels: ['invoiceno', 'invoicenumber', 'invno', 'billno', 'billnumber', 'invoice#', 'bill#', 'invoicenumber'] },
    { field: 'invoiceDate', labels: ['invoicedate', 'billdate', 'invdate'] },
    { field: 'declaredTotalPaise', labels: ['grandtotal', 'nettotal', 'billtotal', 'totalamount', 'amountpayable', 'total'] },
    { field: 'supplierName', labels: ['supplier', 'suppliername', 'distributor', 'company'] },
  ]
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r] ?? []
    for (let c = 0; c < row.length; c++) {
      const label = normalizeHeaderLabel(row[c])
      if (!label) continue
      for (const meta of metaAliases) {
        if (!meta.labels.includes(label)) continue
        // Next non-empty cell to the right; if absent, the cell after a colon.
        let value: unknown = ''
        for (let cc = c + 1; cc < row.length; cc++) {
          if (normalizeHeaderLabel(row[cc]) !== '' || (typeof row[cc] === 'number' && row[cc] !== '')) {
            value = row[cc]
            break
          }
        }
        if (value === '' || value === null || value === undefined) continue
        if (meta.field === 'invoiceNo') {
          if (!out.invoiceNo) out.invoiceNo = String(value).trim()
        } else if (meta.field === 'invoiceDate') {
          if (!out.invoiceDate) out.invoiceDate = parseDateFlexible(value)
        } else if (meta.field === 'declaredTotalPaise') {
          if (out.declaredTotalPaise === null) out.declaredTotalPaise = parseMoneyToPaise(value)
        } else if (meta.field === 'supplierName') {
          if (!out.supplierName) out.supplierName = String(value).trim()
        }
      }
    }
    if (r > headerRowIndex + 200) break
  }
  return out
}

function findHeaderRow(rows: unknown[][]): { index: number; columns: Record<string, number>; headers: Record<number, string> } | null {
  let best: { index: number; columns: Record<string, number>; headers: Record<number, string>; count: number } | null = null
  for (let r = 0; r < Math.min(rows.length, 15); r++) {
    const row = rows[r] ?? []
    const columns: Record<string, number> = {}
    const headers: Record<number, string> = {}
    for (let c = 0; c < row.length; c++) {
      const canonical = canonicalForHeader(String(row[c] ?? ''))
      if (!canonical || columns[canonical] !== undefined) continue
      columns[canonical] = c
      headers[c] = String(row[c] ?? '').trim()
    }
    const count = Object.keys(columns).length
    if (count >= 4 && (!best || count > best.count)) best = { index: r, columns, headers, count }
  }
  return best
}

export function normalizeProductText(raw: string): string {
  return raw.trim().toLowerCase().replace(/\s+/g, ' ')
}

export interface ProductMatch {
  productId: string | null
  matchedBy: string | null
  candidates: Array<{ productId: string; name: string; skuCode: string; unitCode?: string | null }>
}

/** Map a supplier/printed product description to catalogue candidates. Only
 * exact (normalized) matches are accepted: no fuzzy guessing on strength. */
export function matchProductForSupplier(
  db: Db,
  storeId: string,
  supplierId: string | null,
  productText: string | null,
  supplierCode: string | null,
): ProductMatch {
  const candidates = new Map<string, { productId: string; name: string; skuCode: string; unitCode?: string | null; via: string }>()
  const add = (productId: string, via: string, unitCode?: string | null) => {
    const product = getProductLite(db, storeId, productId)
    if (!product) return
    const existing = candidates.get(productId)
    if (existing) {
      if (!existing.unitCode && unitCode) existing.unitCode = unitCode
      return
    }
    candidates.set(productId, { productId, name: product.name, skuCode: product.sku_code, unitCode: unitCode ?? null, via })
  }
  const text = productText ? normalizeProductText(productText) : ''
  const code = supplierCode ? normalizeProductText(supplierCode) : ''

  if (supplierId) {
    const mappings = db
      .prepare('SELECT supplier_code, supplier_name, product_id, unit_code FROM supplier_products WHERE store_id = ? AND supplier_id = ?')
      .all(storeId, supplierId) as Array<{ supplier_code: string; supplier_name: string | null; product_id: string; unit_code: string }>
    for (const m of mappings) {
      const sc = normalizeProductText(m.supplier_code ?? '')
      const sn = m.supplier_name ? normalizeProductText(m.supplier_name) : ''
      if ((code && sc === code) || (text && (sc === text || sn === text))) add(m.product_id, 'supplier_product', m.unit_code)
    }
  }
  // Product aliases (approved names / supplier codes / barcodes) and exact SKU/name.
  const aliases = db.prepare('SELECT product_id, alias, kind FROM product_aliases WHERE store_id = ?').all(storeId) as Array<{ product_id: string; alias: string; kind: string }>
  for (const a of aliases) {
    const at = normalizeProductText(a.alias ?? '')
    if (at && (at === text || (code && at === code))) add(a.product_id, `product_alias_${a.kind}`)
  }
  const products = db.prepare('SELECT id, sku_code, name FROM products WHERE store_id = ?').all(storeId) as Array<{ id: string; sku_code: string; name: string }>
  for (const p of products) {
    const sku = normalizeProductText(p.sku_code ?? '')
    const name = normalizeProductText(p.name ?? '')
    if ((text && (sku === text || name === text)) || (code && sku === code)) add(p.id, 'product_master')
  }
  const list = [...candidates.values()].map(({ via: _via, ...rest }) => rest)
  if (list.length === 1) {
    const only = candidates.get(list[0].productId)!
    return { productId: only.productId, matchedBy: only.via, candidates: list }
  }
  return { productId: null, matchedBy: null, candidates: list }
}

function buildImportRowLine(
  db: Db,
  storeId: string,
  supplierId: string | null,
  fields: {
    productId: string | null
    productText: string | null
    batchNo: string | null
    expiry: { expiryDate: string; expiryPrecision: 'day' | 'month' } | null
    qtyUnits: number | null
    freeUnits: number | null
    ptrPaise: number | null
    mrpPaise: number | null
    taxRateBp: number | null
    hsn: string | null
    discountPaise: number | null
    unitCode: string | null
    sourceRowJson: unknown
  },
): PurchaseLineInput {
  let unitCode = fields.unitCode
  if (fields.productId && !unitCode) {
    const units = getProductUnits(db, fields.productId)
    unitCode = units.find((u) => u.is_default_purchase === 1)?.code ?? units.find((u) => u.factor_to_base === 1)?.code ?? units[0]?.code ?? null
  }
  void supplierId
  return {
    productId: fields.productId,
    productNameText: fields.productText,
    batchNo: fields.batchNo,
    expiryDate: fields.expiry?.expiryDate ?? null,
    expiryPrecision: fields.expiry?.expiryPrecision ?? 'day',
    qtyUnits: fields.qtyUnits ?? 0,
    freeUnits: fields.freeUnits ?? 0,
    unitCode,
    ptrPaise: fields.ptrPaise ?? 0,
    mrpPaise: fields.mrpPaise ?? 0,
    discountPaise: fields.discountPaise ?? 0,
    taxRateBp: fields.taxRateBp,
    hsn: fields.hsn,
    sourceRowJson: fields.sourceRowJson,
  }
}

/**
 * Read-only preview of a CSV/XLSX distributor bill. Detects supported columns,
 * resolves supplier-specific product mappings/aliases, reports row outcomes
 * (matched/ambiguous/unmatched/error) with source-row evidence, computes the
 * file content hash and returns a `suggestedDraft` that can be POSTed to
 * /api/purchases (with row evidence) — preview itself never posts stock or
 * creates a purchase. Malformed files raise a recoverable 422.
 */
export function importPreview(ctx: ServiceContext, input: ImportPreviewInput): ImportPreviewResult {
  assertPermission(ctx, 'purchase.import')
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const now = ctx.now()
  const nowIso = now.toISOString()
  const filename = (input.filename ?? '').trim()
  if (!filename) throw badRequest('VALIDATION_ERROR', 'filename is required for import preview')
  let bytes: Buffer
  try {
    bytes = Buffer.from(String(input.contentBase64 ?? ''), 'base64')
  } catch {
    throw unprocessable('MALFORMED_IMPORT_FILE', 'The file content is not valid base64')
  }
  const contentHash = sha256Hex(bytes)
  const sheet = readImportSheet(filename, bytes)

  return withImmediate(db, () => {
    const headerRow = findHeaderRow(sheet.rows)
    if (!headerRow) {
      throw unprocessable('IMPORT_HEADERS_UNRECOGNIZED', 'No supported column header row was found in the first 15 rows. Expected columns such as Product, Batch, Expiry, Qty, Free, PTR, MRP, Tax%, Total.', {
        filename,
        hint: 'Download the sample CSV template and keep the header labels in one row.',
      })
    }
    // Header fields may be in rows above the column table, on the header row
    // itself, or in a footer "Grand Total" row.
    const meta = detectSheetMeta(sheet.rows, headerRow.index)
    const headerRowMeta = detectSheetMeta([sheet.rows[headerRow.index] ?? []], 0)
    const header = {
      invoiceNo: input.invoiceNo?.trim() || meta.invoiceNo || headerRowMeta.invoiceNo || null,
      invoiceDate: (input.invoiceDate ? parseDateFlexible(input.invoiceDate) : null) ?? meta.invoiceDate ?? headerRowMeta.invoiceDate ?? null,
      declaredTotalPaise:
        input.declaredTotalPaise !== undefined && input.declaredTotalPaise !== null
          ? input.declaredTotalPaise
          : meta.declaredTotalPaise ?? headerRowMeta.declaredTotalPaise ?? null,
      supplierName: meta.supplierName ?? headerRowMeta.supplierName ?? null,
    }
    if (input.invoiceDate && !header.invoiceDate) throw badRequest('INVALID_INVOICE_DATE', 'invoiceDate must be a real date (YYYY-MM-DD)')

    let supplier: { id: string; code: string; name: string; active: boolean } | null = null
    if (input.supplierId) {
      const s = getSupplierRow(db, storeId, input.supplierId)
      if (!s) throw badRequest('SUPPLIER_NOT_FOUND', 'Select a supplier recorded in the supplier master', { supplierId: input.supplierId })
      supplier = { id: s.id, code: s.code, name: s.name, active: Boolean(s.active) }
    }
    // If no supplierId was given, try the supplier name/code detected in the sheet.
    const supplierIssues: ValidationIssue[] = []
    if (!supplier) {
      const detected = header.supplierName ? normalizeProductText(header.supplierName) : ''
      if (detected) {
        const all = db.prepare('SELECT id, code, name, active FROM suppliers WHERE store_id = ?').all(storeId) as unknown as SupplierLite[]
        const matches = all.filter((s) => normalizeProductText(s.name ?? '') === detected || normalizeProductText(s.code ?? '') === detected)
        if (matches.length === 1) supplier = { id: matches[0].id, code: matches[0].code, name: matches[0].name, active: Boolean(matches[0].active) }
        else supplierIssues.push({ code: matches.length > 1 ? 'SUPPLIER_AMBIGUOUS' : 'SUPPLIER_UNMATCHED', message: matches.length > 1 ? 'Supplier name in the file matches more than one supplier; choose supplierId' : `Supplier "${header.supplierName}" is not in the supplier master`, scope: 'header', field: 'supplierId' })
      } else {
        supplierIssues.push({ code: 'SUPPLIER_REQUIRED', message: 'Choose the supplier for this import file (or include a Supplier field in the sheet)', scope: 'header', field: 'supplierId' })
      }
    } else if (!supplier.active) {
      supplierIssues.push({ code: 'SUPPLIER_ARCHIVED', message: `Supplier ${supplier.name} is archived; reactivate it before importing purchases`, scope: 'header', field: 'supplierId' })
    }

    // Merge column mapping: explicit request > saved supplier template > auto-detect.
    let template: Record<string, string> | null = null
    const resolvedSupplier = supplier
    if (resolvedSupplier) {
      const row = db.prepare('SELECT value_json FROM store_settings WHERE store_id = ? AND key = ?').get(storeId, `purchase.import.template.${resolvedSupplier.id}`) as
        | { value_json: string }
        | undefined
      if (row) template = fromJson<Record<string, string> | null>(row.value_json, null)
    }
    let mappingSource: 'request' | 'supplier-template' | 'auto-detect' = 'auto-detect'
    const headerLabels = new Map<string, number>()
    for (let c = 0; c < (sheet.rows[headerRow.index]?.length ?? 0); c++) {
      const h = String(sheet.rows[headerRow.index]?.[c] ?? '').trim()
      if (h) headerLabels.set(normalizeHeaderLabel(h), c)
    }
    let columns: Record<string, number> = { ...headerRow.columns }
    const applyMapping = (mapping: Record<string, string>, source: 'request' | 'supplier-template') => {
      let appliedAny = false
      for (const [canonical, label] of Object.entries(mapping)) {
        if (!IMPORT_COLUMN_ALIASES[canonical]) continue
        const idx = headerLabels.get(normalizeHeaderLabel(label))
        if (idx !== undefined) {
          columns[canonical] = idx
          appliedAny = true
        }
      }
      if (appliedAny) mappingSource = source
    }
    if (input.mapping && Object.keys(input.mapping).length > 0) applyMapping(input.mapping, 'request')
    else if (template) applyMapping(template, 'supplier-template')

    const missingRequired = REQUIRED_IMPORT_COLUMNS.filter((c) => columns[c] === undefined)
    if (missingRequired.length > 0) {
      throw unprocessable('IMPORT_HEADERS_UNRECOGNIZED', `The file is missing required supplier-bill columns: ${missingRequired.join(', ')}`, {
        filename,
        missingColumns: missingRequired,
        detectedColumns: Object.fromEntries(Object.entries(columns).map(([k, v]) => [k, headerRow.headers[v] ?? ''])),
        hint: 'Map your column headers explicitly using the mapping field or save the mapping as a supplier template.',
      })
    }
    if (input.saveTemplate && supplier && input.mapping && Object.keys(input.mapping).length > 0) {
      db.prepare(
        `INSERT INTO store_settings(store_id, key, value_json, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(store_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      ).run(storeId, `purchase.import.template.${supplier.id}`, toJson(input.mapping), nowIso)
      writeAudit(db, {
        storeId,
        actorUserId: ctx.actor.userId,
        action: 'purchase.import.template.saved',
        entityType: 'supplier',
        entityId: supplier.id,
        after: { mapping: input.mapping },
        now,
      })
    }

    const dataRowIndexes: number[] = []
    for (let r = headerRow.index + 1; r < sheet.rows.length; r++) dataRowIndexes.push(r)
    if (dataRowIndexes.length > 2000) throw unprocessable('IMPORT_TOO_MANY_ROWS', 'Import files are limited to 2000 data rows per preview', { rows: dataRowIndexes.length })

    const rows: ImportPreviewResult['rows'] = []
    const allIssues: ValidationIssue[] = []
    let rowNo = 0
    const cell = (row: unknown[], canonical: string): unknown => {
      const idx = columns[canonical]
      return idx === undefined ? undefined : row[idx]
    }
    for (const r of dataRowIndexes) {
      const rawRow = sheet.rows[r] ?? []
      const anyValue = rawRow.some((v) => parseText(v) !== null || typeof v === 'number')
      if (!anyValue) continue
      rowNo += 1
      const productText = parseText(cell(rawRow, 'product'))
      const supplierCode = parseText(cell(rawRow, 'supplierCode'))
      const firstText = normalizeProductText(String(rawRow[0] ?? ''))
      // Footer/total rows (e.g. "Grand Total", "Net Total") are skipped as data rows.
      const productNorm = productText ? normalizeProductText(productText) : ''
      const looksLikeTotal = /^(grand\s*total|net\s*total|bill\s*total|total|amount\s*payable|sub\s*total|taxable\s*value|round\s*off)/.test(productNorm)
      if (looksLikeTotal || (!productText && !supplierCode)) continue

      const raw: Record<string, unknown> = {}
      for (const [canonical, idx] of Object.entries(columns)) raw[canonical] = rawRow[idx] ?? ''
      raw.sheetRow = r + 1
      const issues: ValidationIssue[] = []
      const addIssue = (code: string, message: string, field?: string, extra?: Record<string, unknown>) =>
        issues.push({ code, message, ...(field ? { field } : {}), rowNo, scope: 'line', ...(extra ?? {}) })

      const batchNo = parseText(cell(rawRow, 'batchNo'))
      if (!batchNo) addIssue('BATCH_REQUIRED', 'Batch number is missing', 'batchNo')
      const expiry = parseExpiryFlexible(cell(rawRow, 'expiryDate'))
      if (!expiry) addIssue('INVALID_EXPIRY', `Expiry "${String(cell(rawRow, 'expiryDate') ?? '')}" is missing or not a supported date (DD/MM/YYYY, DD-MM-YYYY, YYYY-MM-DD, MM/YYYY)`, 'expiryDate')
      const qty = parseQty(cell(rawRow, 'qtyUnits'))
      if (qty === null || qty < 1) addIssue('INVALID_QTY', `Billed quantity "${String(cell(rawRow, 'qtyUnits') ?? '')}" is not a positive whole number`, 'qtyUnits')
      const freeRaw = cell(rawRow, 'freeUnits')
      const free = freeRaw === undefined || parseText(freeRaw) === null ? 0 : parseQty(freeRaw)
      if (free === null || free < 0) addIssue('INVALID_FREE_QTY', `Free quantity "${String(freeRaw ?? '')}" is not a non-negative whole number`, 'freeUnits')
      const ptr = parseMoneyToPaise(cell(rawRow, 'ptrPaise'))
      if (ptr === null || ptr < 0) addIssue('INVALID_PTR', `PTR "${String(cell(rawRow, 'ptrPaise') ?? '')}" is not a valid rupee amount`, 'ptrPaise')
      const mrp = parseMoneyToPaise(cell(rawRow, 'mrpPaise'))
      if (mrp === null || mrp <= 0) addIssue('INVALID_MRP', `MRP "${String(cell(rawRow, 'mrpPaise') ?? '')}" is not a valid positive rupee amount`, 'mrpPaise')
      const taxRaw = cell(rawRow, 'taxRateBp')
      const tax = parseText(taxRaw) === null ? null : parseTaxRateToBp(taxRaw)
      if (parseText(taxRaw) !== null && tax === null) addIssue('INVALID_TAX_RATE', `Tax rate "${String(taxRaw ?? '')}" is not a valid percentage`, 'taxRateBp')
      const discountRaw = cell(rawRow, 'discountPaise')
      const discount = parseText(discountRaw) === null ? 0 : parseMoneyToPaise(discountRaw)
      if (discount === null || discount < 0) addIssue('INVALID_DISCOUNT', `Discount "${String(discountRaw ?? '')}" is not a valid rupee amount`, 'discountPaise')
      const hsn = parseText(cell(rawRow, 'hsn'))
      const unitCodeRaw = parseText(cell(rawRow, 'unitCode'))
      const lineTotalRaw = cell(rawRow, 'lineTotalPaise')
      const parsedLineTotal = parseText(lineTotalRaw) === null ? null : parseMoneyToPaise(lineTotalRaw)

      const match = matchProductForSupplier(db, storeId, supplier?.id ?? null, productText, supplierCode)
      let outcome: ImportOutcome = 'matched'
      if (!match.productId) {
        if (match.candidates.length > 1) {
          outcome = 'ambiguous'
          addIssue('PRODUCT_AMBIGUOUS', `"${productText ?? supplierCode ?? ''}" matches ${match.candidates.length} catalogue products; choose one explicitly`, 'productId', {
            candidates: match.candidates,
          })
        } else {
          outcome = 'unmatched'
          addIssue('PRODUCT_UNMATCHED', `"${productText ?? supplierCode ?? ''}" was not matched to a catalogue product or approved supplier mapping`, 'productId', {
            productText,
            supplierCode,
          })
        }
      } else {
        // Mapping unit override, if any.
        if (match.matchedBy === 'supplier_product' && unitCodeRaw === null) {
          const mappingUnit = match.candidates[0]?.unitCode ?? null
          if (mappingUnit) raw.__mappingUnit = mappingUnit
        }
      }
      if (issues.length > 0 && outcome === 'matched') outcome = 'error'

      const line = buildImportRowLine(db, storeId, supplier?.id ?? null, {
        productId: match.productId,
        productText,
        batchNo,
        expiry,
        qtyUnits: qty,
        freeUnits: free ?? 0,
        ptrPaise: ptr,
        mrpPaise: mrp,
        taxRateBp: tax,
        hsn,
        discountPaise: discount ?? 0,
        unitCode: (raw.__mappingUnit as string | undefined) ?? unitCodeRaw,
        sourceRowJson: {
          rowNo,
          sheetRow: r + 1,
          raw: Object.fromEntries(Object.entries(raw).filter(([k]) => k !== '__mappingUnit')),
          outcome,
          matchedBy: match.matchedBy,
          candidates: match.candidates,
          parsed: {
            productText,
            supplierCode,
            batchNo,
            expiry,
            qtyUnits: qty,
            freeUnits: free,
            ptrPaise: ptr,
            mrpPaise: mrp,
            taxRateBp: tax,
            hsn,
            discountPaise: discount,
            lineTotalPaise: parsedLineTotal,
          },
        },
      })
      if (parsedLineTotal !== null && qty !== null && ptr !== null && mrp !== null) {
        const expected = Math.max(0, ptr * qty - (discount ?? 0))
        const taxAmount = tax !== null ? roundHalfUp(BigInt(expected) * BigInt(tax), 10000n) : null
        if (taxAmount !== null && Math.abs(expected + taxAmount - parsedLineTotal) > 1) {
          issues.push({
            code: 'ROW_TOTAL_MISMATCH',
            message: `Row total ${parsedLineTotal} paise differs from computed ${expected + taxAmount} paise (pre-tax ${expected} + tax ${taxAmount})`,
            rowNo,
            scope: 'line',
            field: 'lineTotalPaise',
          })
          if (outcome === 'matched') outcome = 'error'
        }
      }
      for (const issue of issues) allIssues.push(issue)
      rows.push({
        rowNo,
        sheetRow: r + 1,
        outcome,
        productId: match.productId,
        productText: productText ?? supplierCode,
        matchedBy: match.matchedBy,
        candidates: match.candidates,
        issues,
        raw: Object.fromEntries(Object.entries(raw).filter(([k]) => k !== '__mappingUnit')),
        // Unmatched/ambiguous rows stay in the suggested draft as review lines
        // (no productId) so validation blocks posting until they are mapped;
        // they are never silently dropped.
        line,
      })
    }

    if (rows.length === 0) {
      throw unprocessable('IMPORT_NO_ROWS', 'No data rows were found below the header row', { filename, headerRow: headerRow.index + 1 })
    }

    // Header issues: required supplier/invoice identity for the suggested draft.
    const headerIssues: ValidationIssue[] = [...supplierIssues]
    if (!header.invoiceNo) headerIssues.push({ code: 'INVOICE_NO_REQUIRED', message: 'Invoice number was not found in the file; provide invoiceNo or enter it on the draft', scope: 'header', field: 'invoiceNo' })
    if (!header.invoiceDate) headerIssues.push({ code: 'INVALID_INVOICE_DATE', message: 'Invoice date was not found in the file; provide invoiceDate or enter it on the draft', scope: 'header', field: 'invoiceDate' })

    const counts = {
      total: rows.length,
      matched: rows.filter((r) => r.outcome === 'matched').length,
      ambiguous: rows.filter((r) => r.outcome === 'ambiguous').length,
      unmatched: rows.filter((r) => r.outcome === 'unmatched').length,
      error: rows.filter((r) => r.outcome === 'error').length,
      blocked: rows.filter((r) => r.outcome !== 'matched' || r.issues.length > 0).length,
    }

    // Duplicate checks: posted/draft purchase with same supplier+invoice or fingerprint.
    const duplicates = { posted: [] as Array<{ id: string; invoiceNo: string; invoiceDate: string }>, drafts: [] as Array<{ id: string; invoiceNo: string; invoiceDate: string }> }
    const normalizedInvoice = header.invoiceNo ? normalizeInvoiceNo(header.invoiceNo) : ''
    if (supplier && (normalizedInvoice || contentHash)) {
      const dupRows = db
        .prepare(
          `SELECT id, invoice_no, invoice_date, status FROM purchases WHERE store_id = ? AND status IN ('posted','draft') AND (
             (? <> '' AND supplier_id = ? AND invoice_no_normalized = ?) OR source_fingerprint = ?
           ) ORDER BY CASE status WHEN 'posted' THEN 0 ELSE 1 END, created_at ASC`,
        )
        .all(storeId, normalizedInvoice, supplier.id, normalizedInvoice, contentHash) as Array<{ id: string; invoice_no: string; invoice_date: string; status: string }>
      for (const d of dupRows) {
        const item = { id: d.id, invoiceNo: d.invoice_no, invoiceDate: d.invoice_date }
        if (d.status === 'posted') duplicates.posted.push(item)
        else duplicates.drafts.push(item)
      }
    }
    if (duplicates.posted.length > 0) {
      allIssues.push({
        code: 'DUPLICATE_PURCHASE',
        message: `This invoice is already posted (${duplicates.posted[0].invoiceNo}); posting it again will be rejected`,
        scope: 'header',
        existingPurchaseId: duplicates.posted[0].id,
        rowNo: undefined,
      } as ValidationIssue)
    } else if (duplicates.drafts.length > 0) {
      allIssues.push({
        code: 'DUPLICATE_DRAFT',
        message: `A draft already exists for this invoice (${duplicates.drafts[0].invoiceNo})`,
        scope: 'header',
        existingPurchaseId: duplicates.drafts[0].id,
      })
    }

    const canImport = Boolean(supplier && supplier.active && header.invoiceNo && header.invoiceDate && rows.some((r) => r.outcome === 'matched')) && duplicates.posted.length === 0
    let suggestedDraft: PurchaseDraftInput | null = null
    if (supplier && header.invoiceNo && header.invoiceDate) {
      suggestedDraft = {
        supplierId: supplier.id,
        invoiceNo: header.invoiceNo,
        invoiceDate: header.invoiceDate,
        paymentMode: input.paymentMode ?? 'credit',
        declaredTotalPaise: header.declaredTotalPaise,
        shippingPaise: input.shippingPaise ?? 0,
        roundoffPaise: input.roundoffPaise ?? 0,
        notes: input.notes ?? null,
        source: sheet.format === 'xlsx' ? 'xlsx_import' : 'csv_import',
        sourceFingerprint: contentHash,
        sourceFilename: filename,
        lines: rows.map((r) => r.line).filter((l): l is PurchaseLineInput => l !== null),
      }
    }

    return {
      filename,
      format: sheet.format,
      contentHash,
      supplier,
      header,
      columns: Object.fromEntries(Object.entries(columns).map(([k, v]) => [k, headerRow.headers[v] ?? ''])),
      mappingSource,
      rows,
      issues: [...headerIssues, ...allIssues],
      counts,
      duplicates,
      suggestedDraft,
      canImport,
      noPosting: true,
    }
  })
}

/** Sample template helpers: header row labels used by the CSV/XLSX importer and
 * a CSV document generator. Exported so scripts/tests can build templates. */
export const IMPORT_TEMPLATE_HEADERS = [
  'Product',
  'SupplierCode',
  'Batch',
  'Expiry',
  'Qty',
  'Free',
  'PTR',
  'MRP',
  'Tax%',
  'HSN',
  'Discount',
  'Total',
  'Unit',
] as const
