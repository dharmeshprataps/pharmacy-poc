/**
 * POS / billing service: quote, atomic sale posting, invoice history, void,
 * receipt reprint, held sale drafts, invoice-linked returns and return
 * dispositions (POS-01..10, SYS-05/06/12, RX gate at checkout).
 *
 * ── API contract (also documented in the PR) ────────────────────────────────
 *
 * POST /api/sales/quote  { customerId?, customer?, prescriptionId?, items,
 *                           billDiscountPaise?, roundOff? }
 *   Read-only preview. Validates product/unit/stock/MRP and computes line tax.
 *   Unlike posting it does not require an open shift, does not enforce the
 *   discount override or consume the prescription; it reports
 *   `discount.requiresOverride` and an `rx` status block instead.
 *
 * POST /api/sales  { idempotencyKey, shiftId?, customerId?,
 *                    customer?{name,phone,gstin,stateCode,customerType,address},
 *                    prescriptionId?, items:[{productId,unitCode,qtyUnits,
 *                    lots?:[{lotId,qtyBase}],unitPricePaise?,discountPaise?}],
 *                    billDiscountPaise?, roundOff?, notes?,
 *                    tenders:[{mode:'cash'|'upi'|'card'|'credit', amountPaise,
 *                              tenderedPaise?, reference?, status?}] }
 *   `idempotencyKey` may be in the body or the `Idempotency-Key` header.
 *   `items[].unitPricePaise` is per sale unit and must be <= the minimum
 *   derived unit MRP of the allocated lots; omitting it prices each lot
 *   allocation at that lot's MRP (FEFO allocation when `lots` is omitted).
 *   Tenders are required and their `amountPaise` values must sum exactly to
 *   the invoice total. Cash defaults to confirmed; `tenderedPaise` may exceed
 *   the cash amount and the difference is stored as change. UPI/card default
 *   to `pending` (pending digital is never counted as settled cash) and may
 *   be `confirmed` explicitly. Credit requires a customer with an approved
 *   credit limit; outstanding credit is derived from `ledger_entries`.
 *   Credit/return/void ledger rows use the signed customer-party convention:
 *   invoice +, return/refund −. Cash rows are appended to `cash_movements`
 *   (sale +, refund −). Every cash row is attached to an open shift: a sale
 *   requires one, and a cash refund/void requires an open shift at the time of
 *   the refund (409 NO_OPEN_SHIFT otherwise, before any row is written) so
 *   FIN-01 expected cash always includes the refund. A credit refund or a
 *   void of a non-cash sale needs no shift.
 *   A pending UPI/card tender can later be manually confirmed or failed through
 *   `POST /api/tenders/:id/confirm|fail` (payment.manage; idempotent state
 *   transitions recorded in tender_events + audit). Confirming never creates a
 *   cash movement; pending/failed digital is never counted as settled cash.
 *   Response is the sale detail plus `warnings` (e.g. BELOW_COST,
 *   PENDING_TENDER). A replay with the same idempotency key and payload
 *   returns the stored body without new stock, tender, register or audit rows.
 *
 * POST /api/sales/:id/void { idempotencyKey, reason }  (owner, sale.void)
 *   Only while no return exists. Restores stock to saleable, records
 *   `sale_voids`, reverses confirmed cash (requires an open shift; 409
 *   NO_OPEN_SHIFT when none) and credit, marks confirmed digital tenders
 *   `refunded` and pending digital tenders `failed` (linked tender events, no
 *   cash row), keeps the original sale and its H1 register rows (append-only)
 *   and marks the sale `voided`.
 *
 * POST /api/sales/:id/reprint { format?: 'a4'|'thermal'|'json', width?,
 *                               note? }  (sale.reprint) logs action `reprint`.
 * GET  /api/sales/:id/receipt?format=a4|thermal|json&width=58mm|80mm
 *   logs action `print`; A4/thermal return self-contained printable HTML and
 *   `format=json` returns { format, receipt, printEventId, reprintCount }.
 *
 * Sale drafts: held carts never touch stock; posting revalidates everything.
 * Returns: POST /api/sales/:id/returns { idempotencyKey, items:[{saleLineId,
 *   qtyBase}], reason, refundMode:'cash'|'credit', notes? }. A cash refund
 *   needs an open shift (409 NO_OPEN_SHIFT); credit needs none. Returned stock
 *   is appended to the `quarantined` bucket only. Amounts reverse using cumulative
 *   rounding so a full return exactly reverses gross, discount, taxable,
 *   CGST/SGST/IGST, total and COGS. Dispositions move quarantined stock to
 *   saleable/disposed or keep it quarantined for supplier return; they never
 *   change financial records.
 */
import { z } from 'zod'
import type { Db } from '../db'
import { newId, toJson, fromJson, withImmediate, withIdempotentOperation, pagination } from '../db'
import type { ServiceContext } from '../context'
import { assertPermission, businessDate } from '../context'
import { writeAudit } from '../audit'
import { enqueueOutboxOperation, findPaymentReferenceConflict, syncDigitalPaymentOutboxOnTenderResolution } from './outbox-enqueue'
import { AppError, badRequest, conflict, forbidden, notFound } from '../../shared/errors'
import { isIsoDate } from '../../shared/dates'
import {
  allocateInvoiceNumber,
  getStoreRow,
  getStoreSettings,
  sellerSnapshot,
  type StoreRow,
} from './platform'
import {
  getProduct,
  getProductUnit,
  getRuleForDate,
  listEligibleLots,
  planSaleAllocations,
  appendStockMovement,
  moveStockState,
  type LotRow,
  type ProductRow,
  type ProductUnitRow,
  type ProductRuleRow,
  type SaleAllocation,
} from './inventory-core'
import {
  applyReservationConsumption,
  resolveSaleReservations,
  type LinkedCustomerRequestInfo,
} from './inventory'
import { reconcileCustomerRequestAfterSale } from './customers'
import { getQuarantineHoldSummary, holdDetails, lotHasPendingExcursion, pendingExcursionIds } from './quarantine-holds'
import {
  priceBill,
  computeReturnReversal,
  computeLotCogsReversal,
  computeRoundoffReversal,
  DEFAULT_DISCOUNT_THRESHOLDS,
  type PricingAllocationInput,
  type PricingLineInput,
  type PricingThresholds,
  type PricedBill,
  type DiscountViolation,
} from './pricing'
import { evaluateOffersForSale, type OfferEvaluation } from './offers'
import {
  computeWholesaleRuleDiscount,
  getWholesalePolicyView,
  getWholesaleSettingsRow,
  resolveWholesaleLinePricing,
  type ResolvedWholesaleLine,
  type WholesaleEligibleSchemeView,
} from './wholesale'
import {
  buildReceiptModel,
  renderReceiptHtml,
  type ReceiptModel,
  type ReceiptFormat,
  type ThermalWidth,
} from './receipts'
import { rxLineRemainingQty, rxLineTotalAuthorized } from './prescriptions'
import type { Permission } from '../../shared/permissions'
import {
  hasVerifiedSubstitutionForReplacement,
  latestSubstitutionForSale,
  listVerifiedSubstitutionsForSale,
  productsCompositionEquivalent,
  saleSubstitutionEvidence,
  validateSubstitutionForSale,
  type RxSubstitutionRow,
} from './composition-reference'

// ───────────────────────────── Zod request schemas ─────────────────────────

const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/

export const saleCustomerSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  phone: z.string().trim().max(30).optional().nullable(),
  gstin: z.string().trim().max(20).optional().nullable(),
  stateCode: z.string().trim().max(2).optional().nullable(),
  customerType: z.enum(['individual', 'business']).optional(),
  address: z.string().trim().max(500).optional().nullable(),
})

export const saleItemSchema = z.object({
  productId: z.string().trim().min(1),
  unitCode: z.string().trim().min(1).max(40),
  qtyUnits: z.number().int().positive(),
  lots: z
    .array(z.object({ lotId: z.string().trim().min(1), qtyBase: z.number().int().positive() }))
    .min(1)
    .optional(),
  unitPricePaise: z.number().int().positive().optional(),
  discountPaise: z.number().int().nonnegative().optional(),
  /**
   * STK-01 wholesale line fields — valid only with top-level `saleMode: 'wholesale'`.
   * `tradeSchemeId` is an EXPLICIT opt-in to an approved paid+free scheme; free goods are
   * never added silently. `freeQtyUnits` (when supplied) must equal the scheme multiple.
   * `manualRatePaise` (+ `overrideReason`) is a permissioned manual rate (wholesale.override).
   */
  tradeSchemeId: z.string().trim().min(1).optional(),
  freeQtyUnits: z.number().int().nonnegative().optional(),
  manualRatePaise: z.number().int().positive().optional(),
  overrideReason: z.string().trim().max(300).optional(),
})

export const tenderSchema = z.object({
  mode: z.enum(['cash', 'upi', 'card', 'credit']),
  amountPaise: z.number().int().positive(),
  tenderedPaise: z.number().int().nonnegative().optional(),
  reference: z.string().trim().max(120).optional().nullable(),
  status: z.enum(['pending', 'confirmed']).optional(),
})

const saleCoreSchema = z.object({
  shiftId: z.string().trim().min(1).optional(),
  customerId: z.string().trim().min(1).optional(),
  customer: saleCustomerSchema.optional(),
  prescriptionId: z.string().trim().min(1).optional(),
  /** CRM-02: link this sale to a customer request; its held stock is consumed and the request progresses. */
  customerRequestId: z.string().trim().min(1).optional(),
  /** Explicit reservations to consume at sale commit (generic/manual holds or a request's holds). */
  reservationIds: z.array(z.string().trim().min(1)).max(100).optional(),
  /**
   * POS-11: explicit offer selection. Omit to auto-apply the deterministic best eligible offers
   * (the normal counter default); pass `[]` for no offers; pass ids to apply exactly the chosen
   * eligible offers. Any selected expired/ineligible offer is rejected with 409 OFFER_NOT_ELIGIBLE.
   */
  offerIds: z.array(z.string().trim().min(1)).max(30).optional(),
  /** STK-01: explicit wholesale mode. Default/omitted = retail; retail flow and offers are unchanged. */
  saleMode: z.enum(['retail', 'wholesale']).optional(),
  items: z.array(saleItemSchema).min(1).max(200),
  billDiscountPaise: z.number().int().nonnegative().optional(),
  roundOff: z.boolean().optional(),
  notes: z.string().trim().max(1000).optional(),
  tenders: z.array(tenderSchema).min(1).max(20),
})

export const saleRequestSchema = saleCoreSchema.extend({
  idempotencyKey: z.string().trim().min(1).max(200),
})

export const saleQuoteSchema = z.object({
  customerId: z.string().trim().min(1).optional(),
  customer: saleCustomerSchema.optional(),
  prescriptionId: z.string().trim().min(1).optional(),
  customerRequestId: z.string().trim().min(1).optional(),
  reservationIds: z.array(z.string().trim().min(1)).max(100).optional(),
  offerIds: z.array(z.string().trim().min(1)).max(30).optional(),
  saleMode: z.enum(['retail', 'wholesale']).optional(),
  items: z.array(saleItemSchema).min(1).max(200),
  billDiscountPaise: z.number().int().nonnegative().optional(),
  roundOff: z.boolean().optional(),
})

export const draftPayloadSchema = saleCoreSchema.extend({
  tenders: z.array(tenderSchema).min(1).max(20).optional(),
})

export const draftCreateSchema = z.object({
  label: z.string().trim().max(120).optional().nullable(),
  customerId: z.string().trim().min(1).optional(),
  customer: saleCustomerSchema.optional(),
  payload: draftPayloadSchema,
})

export const draftPatchSchema = z.object({
  label: z.string().trim().max(120).optional().nullable(),
  customerId: z.string().trim().min(1).optional(),
  customer: saleCustomerSchema.optional(),
  payload: draftPayloadSchema.partial().optional(),
})

export const draftPostSchema = z.object({
  idempotencyKey: z.string().trim().min(1).max(200),
  payload: draftPayloadSchema.partial().optional(),
})

export const saleReturnSchema = z.object({
  idempotencyKey: z.string().trim().min(1).max(200),
  items: z
    .array(
      z.object({
        saleLineId: z.string().trim().min(1),
        qtyBase: z.number().int().positive(),
        /** STK-01 wholesale: paid returns refund the paid value; free returns refund nothing (COGS/stock only). Default paid. */
        kind: z.enum(['paid', 'free']).optional(),
      }),
    )
    .min(1)
    .max(200),
  reason: z.string().trim().min(1).max(500),
  refundMode: z.enum(['cash', 'credit']),
  notes: z.string().trim().max(1000).optional(),
})

export const returnDispositionSchema = z.object({
  returnLotId: z.string().trim().min(1),
  decision: z.enum(['saleable', 'disposed', 'supplier_return']),
  reason: z.string().trim().min(1).max(500),
})

export const saleVoidSchema = z.object({
  idempotencyKey: z.string().trim().min(1).max(200),
  reason: z.string().trim().min(1).max(500),
})

export const reprintSchema = z.object({
  format: z.enum(['a4', 'thermal', 'json']).optional(),
  width: z.enum(['58mm', '80mm']).optional(),
  note: z.string().trim().max(300).optional(),
})

export const tenderActionSchema = z.object({
  reference: z.string().trim().max(120).optional().nullable(),
  note: z.string().trim().max(300).optional(),
})

export type SaleRequest = z.infer<typeof saleRequestSchema>
export type SaleQuoteRequest = z.infer<typeof saleQuoteSchema>
export type DraftPayload = z.infer<typeof draftPayloadSchema>
export type DraftCreateRequest = z.infer<typeof draftCreateSchema>
export type DraftPatchRequest = z.infer<typeof draftPatchSchema>
export type DraftPostRequest = z.infer<typeof draftPostSchema>
export type SaleReturnRequest = z.infer<typeof saleReturnSchema>
export type ReturnDispositionRequest = z.infer<typeof returnDispositionSchema>
export type SaleVoidRequest = z.infer<typeof saleVoidSchema>
export type ReprintRequest = z.infer<typeof reprintSchema>
export type TenderActionRequest = z.infer<typeof tenderActionSchema>

/** Validate a stored/merged draft payload as a full sale request. */
export function parseSaleRequestPayload(data: unknown, message = 'Sale request validation failed'): SaleRequest {
  const result = saleRequestSchema.safeParse(data)
  if (!result.success) {
    throw badRequest(
      'VALIDATION_ERROR',
      message,
      result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    )
  }
  return result.data
}

// ───────────────────────────────── Row shapes ──────────────────────────────

interface SaleRow {
  id: string
  store_id: string
  invoice_series: string
  invoice_number: number
  invoice_no: string
  status: 'posted' | 'voided'
  business_date: string
  sold_at: string
  customer_id: string | null
  customer_snapshot_json: string
  seller_snapshot_json: string
  shift_id: string | null
  prescription_id: string | null
  gross_paise: number
  discount_paise: number
  taxable_paise: number
  cgst_paise: number
  sgst_paise: number
  igst_paise: number
  roundoff_paise: number
  total_paise: number
  cogs_paise: number
  notes: string | null
  created_by: string
  created_at: string
  voided_at: string | null
  void_reason: string | null
  voided_by: string | null
  idempotency_key: string | null
  source_draft_id: string | null
  customer_request_id: string | null
  quotation_id?: string | null
  sale_mode?: 'retail' | 'wholesale'
  wholesale_policy?: string | null
  wholesale_policy_reference?: string | null
}

interface SaleLineRow {
  id: string
  sale_id: string
  line_no: number
  product_id: string
  product_snapshot_json: string
  unit_code: string
  qty_units: number
  qty_base: number
  unit_mrp_paise: number
  unit_price_paise: number
  gross_paise: number
  discount_paise: number
  taxable_paise: number
  tax_rate_bp: number
  tax_inclusive: number
  cgst_paise: number
  sgst_paise: number
  igst_paise: number
  line_total_paise: number
  cogs_paise: number
  hsn: string | null
  schedule: string | null
  prescription_line_id: string | null
  substitution_id: string | null
  substituted_for_product_id: string | null
  paid_qty_units?: number | null
  free_qty_units?: number | null
  paid_qty_base?: number | null
  free_qty_base?: number | null
  price_basis?: string | null
  price_rule_id?: string | null
  price_rule_code?: string | null
  price_rule_name?: string | null
  price_rule_rate_paise?: number | null
  price_rule_rate_unit?: string | null
  price_rule_discount_bp?: number | null
  trade_scheme_id?: string | null
  trade_scheme_code?: string | null
  trade_scheme_name?: string | null
  scheme_gst_policy?: string | null
  override_reason?: string | null
  override_by?: string | null
  created_at: string
}

interface SaleLineLotRow {
  id: string
  sale_line_id: string
  sale_id: string
  lot_id: string
  product_id: string
  qty_base: number
  unit_cost_micros: number
  cogs_paise: number
  mrp_snapshot_paise: number
  expiry_snapshot: string | null
  batch_snapshot: string | null
  created_at: string
}

interface TenderRow {
  id: string
  sale_id: string
  mode: 'cash' | 'upi' | 'card' | 'credit'
  amount_paise: number
  tendered_paise: number
  change_paise: number
  reference: string | null
  status: 'confirmed' | 'pending' | 'failed' | 'refunded'
  provider_status: string | null
  manually_confirmed_by: string | null
  confirmed_at: string | null
  created_at: string
}

interface ShiftRow {
  id: string
  store_id: string
  status: 'open' | 'closed'
  opened_by: string
  opened_at: string
}

interface CustomerRow {
  id: string
  store_id: string
  name: string
  phone: string | null
  gstin: string | null
  customer_type: 'individual' | 'business'
  state_code: string | null
  address: string | null
  credit_limit_paise: number
  active: number
}

interface SaleReturnRow {
  id: string
  store_id: string
  return_no: string
  sale_id: string
  business_date: string
  reason: string
  notes: string | null
  refund_mode: 'cash' | 'credit' | 'original'
  refund_total_paise: number
  taxable_reversed_paise: number
  tax_reversed_paise: number
  cogs_reversed_paise: number
  created_by: string
  created_at: string
}

interface SaleReturnLineRow {
  id: string
  return_id: string
  sale_line_id: string
  sale_id: string
  product_id: string
  unit_code: string
  qty_units: number
  qty_base: number
  unit_price_paise: number
  gross_reversed_paise: number
  discount_reversed_paise: number
  taxable_reversed_paise: number
  cgst_reversed_paise: number
  sgst_reversed_paise: number
  igst_reversed_paise: number
  total_reversed_paise: number
  cogs_reversed_paise: number
  tax_rate_bp: number
  created_at: string
}

interface SaleReturnLotRow {
  id: string
  return_line_id: string
  return_id: string
  sale_id: string
  sale_line_lot_id: string
  lot_id: string
  product_id: string
  qty_base: number
  cogs_reversed_paise: number
  disposition: 'quarantined' | 'saleable' | 'disposed' | 'supplier_return'
  disposition_by: string | null
  disposition_at: string | null
  disposition_reason: string | null
  created_at: string
}

interface SaleDraftRow {
  id: string
  store_id: string
  label: string | null
  customer_id: string | null
  customer_json: string
  payload_json: string
  status: 'held' | 'posted' | 'cancelled'
  version: number
  created_by: string
  created_at: string
  updated_at: string
  sale_id: string | null
}

interface PrescriptionRow {
  id: string
  store_id: string
  patient_name: string
  patient_address: string | null
  prescriber_name: string
  prescriber_address: string | null
  rx_date: string
  reference: string | null
  status: string
  verified_by: string | null
  verified_at: string | null
}

interface PrescriptionLineRow {
  id: string
  prescription_id: string
  product_id: string
  prescribed_text: string | null
  authorized_qty_base: number
  fulfilled_qty_base: number
  refills_allowed: number
  refills_used: number
  match_status: 'matched' | 'mismatch' | 'unverified'
  verified_by: string | null
  verified_at: string | null
  created_at: string
}

// ────────────────────────────── Small helpers ───────────────────────────────

function requireAnyPermission(ctx: Pick<ServiceContext, 'actor'>, permissions: Permission[]): void {
  if (!permissions.some((p) => ctx.actor.permissions.has(p))) {
    throw forbidden(`Missing permission: ${permissions.join(' or ')}`, { permission: permissions[0] })
  }
}

function uniqueBatchNo(allocations: SaleAllocation[]): string | null {
  const batches: string[] = []
  for (const a of allocations) {
    const batch = a.lot.batch_no
    if (batch && !batches.includes(batch)) batches.push(batch)
  }
  return batches.length ? batches.join(', ') : null
}

function findOpenShift(db: Db, storeId: string, actorUserId: string): ShiftRow | undefined {
  const own = db
    .prepare("SELECT * FROM shifts WHERE store_id = ? AND status = 'open' AND opened_by = ? ORDER BY opened_at DESC LIMIT 1")
    .get(storeId, actorUserId) as ShiftRow | undefined
  if (own) return own
  return db
    .prepare("SELECT * FROM shifts WHERE store_id = ? AND status = 'open' ORDER BY opened_at DESC LIMIT 1")
    .get(storeId) as ShiftRow | undefined
}

function resolveOpenShift(db: Db, storeId: string, actorUserId: string, shiftId?: string): ShiftRow {
  if (shiftId) {
    const shift = db.prepare('SELECT * FROM shifts WHERE id = ? AND store_id = ?').get(shiftId, storeId) as ShiftRow | undefined
    if (!shift) throw notFound('Shift')
    if (shift.status !== 'open') throw conflict('SHIFT_NOT_OPEN', 'The selected shift is not open', { shiftId })
    return shift
  }
  const shift = findOpenShift(db, storeId, actorUserId)
  if (!shift) throw conflict('NO_OPEN_SHIFT', 'Open a cash shift before posting a sale')
  return shift
}

function thresholdsFromSettings(settings: Record<string, unknown>): PricingThresholds {
  const raw = settings['sale.discount.thresholds'] ?? settings['sales.discount.thresholds']
  const pick = (value: unknown, fallback: number): number =>
    typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 10000 ? value : fallback
  if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>
    return { lineBp: pick(obj.lineBp, DEFAULT_DISCOUNT_THRESHOLDS.lineBp), billBp: pick(obj.billBp, DEFAULT_DISCOUNT_THRESHOLDS.billBp) }
  }
  return {
    lineBp: pick(settings['sale.discount.lineThresholdBp'], DEFAULT_DISCOUNT_THRESHOLDS.lineBp),
    billBp: pick(settings['sale.discount.billThresholdBp'], DEFAULT_DISCOUNT_THRESHOLDS.billBp),
  }
}

function normalizeStateCode(value: unknown, field: string): string | null {
  if (value === undefined || value === null || value === '') return null
  const s = String(value).trim()
  if (!/^[0-9]{2}$/.test(s) || s === '00' || s === '99') throw badRequest('INVALID_STATE_CODE', `${field} must be a real two-digit GST state code`)
  return s
}

function normalizeGstin(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null
  const s = String(value).trim().toUpperCase()
  if (!GSTIN_RE.test(s)) throw badRequest('INVALID_GSTIN', 'Customer GSTIN must be a valid 15-character GSTIN')
  return s
}

function customerSnapshotFromRow(row: CustomerRow): Record<string, unknown> {
  return {
    id: row.id,
    name: row.name,
    phone: row.phone,
    gstin: row.gstin,
    stateCode: row.state_code,
    customerType: row.customer_type,
    address: row.address,
  }
}

function normalizeInlineCustomer(inline: z.infer<typeof saleCustomerSchema>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (inline.name !== undefined) {
    if (!inline.name.trim()) throw badRequest('VALIDATION_ERROR', 'Customer name cannot be empty')
    out.name = inline.name.trim()
  }
  if (inline.phone !== undefined) out.phone = inline.phone?.trim() || null
  if (inline.gstin !== undefined) out.gstin = normalizeGstin(inline.gstin)
  if (inline.stateCode !== undefined) out.stateCode = normalizeStateCode(inline.stateCode, 'Customer state code')
  if (inline.customerType !== undefined) out.customerType = inline.customerType
  if (inline.address !== undefined) out.address = inline.address?.trim() || null
  return out
}

interface ResolvedCustomer {
  customerId: string | null
  customerRow: CustomerRow | null
  snapshot: Record<string, unknown>
}

function resolveCustomer(
  db: Db,
  storeId: string,
  customerId: string | undefined,
  inline: z.infer<typeof saleCustomerSchema> | undefined,
): ResolvedCustomer {
  let row: CustomerRow | null = null
  let snapshot: Record<string, unknown> = {}
  if (customerId) {
    row = (db.prepare('SELECT * FROM customers WHERE id = ? AND store_id = ?').get(customerId, storeId) as CustomerRow | undefined) ?? null
    if (!row) throw notFound('Customer')
    if (!row.active) throw conflict('CUSTOMER_INACTIVE', 'This customer is inactive and cannot be billed')
    snapshot = customerSnapshotFromRow(row)
  }
  if (inline) {
    const norm = normalizeInlineCustomer(inline)
    snapshot = { ...snapshot, ...norm }
    if (!snapshot.name) throw badRequest('VALIDATION_ERROR', 'A walk-in customer name is required when customer details are supplied')
  }
  return { customerId: row ? row.id : null, customerRow: row, snapshot }
}

// ─────────────────────────── Prepared sale / pricing ────────────────────────

interface PreparedLine {
  index: number
  product: ProductRow
  unit: ProductUnitRow
  rule: ProductRuleRow
  allocations: SaleAllocation[]
  /** Aligned with `allocations`: which stock-state bucket each lot slice comes out of. */
  allocationSources: Array<'saleable' | 'reserved'>
  /** Reservation rows consumed by this line (applied after the named sale line exists). */
  reservationTake: Array<{ reservationId: string; qtyBase: number }>
  qtyBase: number
  requiresPrescription: boolean
  h1: boolean
  schedule: string
  pricingInput: PricingLineInput
  /** STK-01 wholesale resolution for this line (null in retail mode). */
  wholesale: ResolvedWholesaleLine | null
}

interface PreparedSale {
  store: StoreRow
  settings: Record<string, unknown>
  businessDate: string
  customerId: string | null
  customerRow: CustomerRow | null
  customerSnapshot: Record<string, unknown>
  interState: boolean
  shift: ShiftRow | null
  lines: PreparedLine[]
  priced: PricedBill
  thresholds: PricingThresholds
  /** Customer request linked to this sale (explicit customerRequestId or unambiguous auto-link). */
  linkedRequest: LinkedCustomerRequestInfo | null
  /** POS-11 offer evaluation (applied/available/rejected + per-line authorized offer discounts). */
  offerEvaluation: OfferEvaluation
  /** STK-01: explicit sale mode; wholesale skips retail offers and uses price-basis rules/schemes. */
  saleMode: 'retail' | 'wholesale'
  wholesalePolicy: string | null
  wholesalePolicyReference: string | null
}

function prepareSale(
  ctx: ServiceContext,
  input: Pick<SaleQuoteRequest, 'customerId' | 'customer' | 'items' | 'billDiscountPaise' | 'roundOff' | 'customerRequestId' | 'reservationIds' | 'offerIds' | 'saleMode'> & {
    shiftId?: string
    prescriptionId?: string
  },
  options: { requireShift: boolean; allowShortage?: boolean },
): PreparedSale {
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const store = getStoreRow(db, storeId)
  const bizDate = store.business_date
  const settings = getStoreSettings(db, storeId)
  const resolved = resolveCustomer(db, storeId, input.customerId, input.customer)
  const saleMode: 'retail' | 'wholesale' = input.saleMode === 'wholesale' ? 'wholesale' : 'retail'
  const hasWholesaleFields = input.items.some(
    (item) => item.tradeSchemeId !== undefined || item.freeQtyUnits !== undefined || item.manualRatePaise !== undefined || item.overrideReason !== undefined,
  )
  if (saleMode === 'retail' && hasWholesaleFields) {
    throw badRequest('WHOLESALE_MODE_REQUIRED', 'Wholesale line fields (tradeSchemeId / freeQtyUnits / manualRatePaise / overrideReason) require saleMode: "wholesale"')
  }
  if (saleMode === 'wholesale') {
    // Retail/wholesale separation: POS-11 offers never apply to wholesale trade-scheme lines,
    // and wholesale uses price-basis rules + trade schemes instead of a bill-level manual discount.
    if (input.offerIds && input.offerIds.length > 0) {
      throw conflict('WHOLESALE_OFFERS_NOT_APPLICABLE', 'POS-11 retail offers do not apply to wholesale trade-scheme lines; omit offerIds in wholesale mode', { offerIds: input.offerIds })
    }
    if (input.billDiscountPaise && input.billDiscountPaise > 0) {
      throw conflict('WHOLESALE_BILL_DISCOUNT_NOT_ALLOWED', 'Wholesale mode uses price-basis rules/trade schemes and line discounts; a bill-level manual discount is not supported', { billDiscountPaise: input.billDiscountPaise })
    }
    if (input.items.some((item) => item.lots && item.lots.length > 0)) {
      throw conflict('WHOLESALE_EXPLICIT_LOTS_NOT_SUPPORTED', 'Wholesale mode allocates paid+free units by FEFO; explicit lot selection is not supported', {})
    }
  }
  const custState = typeof resolved.snapshot.stateCode === 'string' ? resolved.snapshot.stateCode : null
  const interState = Boolean(custState && store.state_code && custState !== store.state_code)
  // CRM-02 consume-on-sale: sweep elapsed holds, resolve matching reservations (FEFO) and
  // validate linked customer request/customer/reservation selection before allocating lots.
  const reservationPlan = resolveSaleReservations(ctx, {
    customerId: resolved.customerId,
    customerRequestId: input.customerRequestId,
    reservationIds: input.reservationIds,
    productIds: input.items.map((item) => item.productId),
    explicitLotProductIds: input.items.filter((item) => item.lots && item.lots.length > 0).map((item) => item.productId),
  })
  const reservationPools = new Map<string, Array<{ reservationId: string; lot: LotRow; remainingBase: number }>>()
  for (const candidate of reservationPlan.candidates) {
    const pool = reservationPools.get(candidate.reservation.product_id) ?? []
    pool.push({ reservationId: candidate.reservation.id, lot: candidate.lot, remainingBase: Number(candidate.reservation.qty_base) })
    reservationPools.set(candidate.reservation.product_id, pool)
  }
  const lines: PreparedLine[] = []
  const pricingInputs: PricingLineInput[] = []
  for (let index = 0; index < input.items.length; index++) {
    const item = input.items[index]
    const product = getProduct(db, storeId, item.productId)
    if (product.status !== 'active') {
      throw conflict('PRODUCT_ARCHIVED', `"${product.name}" is archived and cannot be sold`, { productId: product.id, status: product.status })
    }
    const unit = getProductUnit(db, product.id, item.unitCode)
    if (!unit.can_sell) {
      throw conflict('UNIT_NOT_SELLABLE', `Unit "${unit.code}" cannot be used for sales of ${product.name}`, {
        productId: product.id,
        unitCode: unit.code,
      })
    }
    // Non-splittable products may be sold in whole packs or bulk units that are exact whole
    // multiples of the pack (e.g. a box/case of 12 bottles for a single-bottle pack product);
    // loose base units remain blocked. This lets wholesale case orders use the shared pack factors.
    if (!product.splittable && unit.factor_to_base % product.pack_size_base !== 0) {
      throw conflict('UNIT_NOT_SELLABLE', `"${product.name}" is not splittable; sell whole packs only`, {
        productId: product.id,
        unitCode: unit.code,
        factorToBase: unit.factor_to_base,
        packSizeBase: product.pack_size_base,
      })
    }
    if (saleMode === 'wholesale' && item.unitPricePaise !== undefined) {
      throw badRequest('WHOLESALE_RATE_INPUT_NOT_SUPPORTED', 'Wholesale mode prices from price rules or manualRatePaise + overrideReason; unitPricePaise is the retail override field', { productId: product.id })
    }
    let paidQtyBase = item.qtyUnits * unit.factor_to_base
    let qtyBase = paidQtyBase
    let wholesale: ResolvedWholesaleLine | null = null
    if (saleMode === 'wholesale') {
      const unitRows = db.prepare('SELECT code, factor_to_base, can_sell FROM product_units WHERE product_id = ?').all(product.id) as Array<{ code: string; factor_to_base: number; can_sell: number }>
      wholesale = resolveWholesaleLinePricing(db, {
        storeId,
        businessDate: bizDate,
        customerId: resolved.customerId,
        customerCategory: (resolved.customerRow as { customer_category?: string | null } | null)?.customer_category ?? null,
        product: { id: product.id, name: product.name, category: (product as { category?: string | null }).category ?? null, manufacturer: product.manufacturer ?? null },
        unit: { code: unit.code, factor_to_base: unit.factor_to_base },
        units: unitRows,
        qtyUnits: item.qtyUnits,
        fields: { tradeSchemeId: item.tradeSchemeId, freeQtyUnits: item.freeQtyUnits, manualRatePaise: item.manualRatePaise, overrideReason: item.overrideReason },
        actorUserId: ctx.actor.userId,
        actorPermissions: ctx.actor.permissions,
      })
      paidQtyBase = wholesale.paidQtyBase
      qtyBase = wholesale.totalQtyBase
    }
    const rule = getRuleForDate(db, storeId, product.id, bizDate)
    if (!rule) {
      throw conflict('CLASSIFICATION_UNVERIFIED', `No effective classification rule covers "${product.name}" for ${bizDate}; the sale is blocked`, {
        productId: product.id,
        businessDate: bizDate,
      })
    }
    if (rule.schedule === 'x' || rule.schedule === 'ndps') {
      throw conflict(
        'PRODUCT_BLOCKED',
        `Schedule ${rule.schedule.toUpperCase()} products are out of scope for this POC and cannot be dispensed`,
        { productId: product.id, schedule: rule.schedule, reason: rule.schedule === 'x' ? 'SCHEDULE_X_UNSUPPORTED' : 'NDPS_UNSUPPORTED' },
      )
    }
    if (rule.schedule === 'unverified' || !rule.classification_verified) {
      throw conflict('CLASSIFICATION_UNVERIFIED', `The drug classification for "${product.name}" has not been verified; the sale is blocked`, {
        productId: product.id,
        schedule: rule.schedule,
        classificationVerified: Boolean(rule.classification_verified),
      })
    }
    // Consume matching reservations first (they are already out of the saleable pool), then
    // allocate the remainder from saleable stock via the normal FEFO/explicit planner.
    const pool = reservationPools.get(product.id) ?? []
    let remainingToAllocate = qtyBase
    const reservationAllocations: SaleAllocation[] = []
    const reservationTake: Array<{ reservationId: string; qtyBase: number }> = []
    for (const candidate of pool) {
      if (remainingToAllocate <= 0) break
      const take = Math.min(remainingToAllocate, candidate.remainingBase)
      if (take <= 0) continue
      candidate.remainingBase -= take
      remainingToAllocate -= take
      reservationTake.push({ reservationId: candidate.reservationId, qtyBase: take })
      reservationAllocations.push({
        lot: { ...candidate.lot, saleable: 0, rack_display: candidate.lot.rack ?? '', active_recall_id: null },
        qtyBase: take,
        mrpPaise: candidate.lot.mrp_paise,
        packSizeBase: candidate.lot.pack_size_base,
        unitCostMicros: candidate.lot.landed_cost_micros,
      })
    }
    let saleableAllocations: SaleAllocation[] = []
    if (remainingToAllocate > 0) {
      if (options.allowShortage) {
        // STK-02 order quoting: pricing snapshot may be prepared while some/all stock is short
        // (backorder). Allocate what is eligible, then pad the remaining base with a pricing-only
        // slice using an eligible lot's MRP/pack/cost (or any lot of the product). No stock is
        // reserved or moved here; the real FEFO allocation, MRP cap and stock gate run at invoice.
        const eligible = listEligibleLots(db, storeId, product.id, bizDate)
        let need = remainingToAllocate
        const padded: SaleAllocation[] = []
        for (const lot of eligible) {
          if (need <= 0) break
          const take = Math.min(need, lot.saleable)
          if (take <= 0) continue
          padded.push({ lot, qtyBase: take, mrpPaise: lot.mrp_paise, packSizeBase: lot.pack_size_base, unitCostMicros: lot.landed_cost_micros })
          need -= take
        }
        if (need > 0) {
          const fallback =
            (eligible[0] as unknown as Record<string, any>) ??
            (db.prepare('SELECT * FROM lots WHERE store_id = ? AND product_id = ? ORDER BY expiry_date DESC, rowid DESC LIMIT 1').get(storeId, product.id) as Record<string, any> | undefined)
          const fallbackLot = fallback
            ? { ...(fallback as any), id: String(fallback.id), rack: fallback.rack ?? '', saleable: 0, rack_display: '', active_recall_id: null }
            : { id: '__price_only__', mrp_paise: 1000000000, pack_size_base: product.pack_size_base }
          padded.push({
            lot: fallbackLot as never,
            qtyBase: need,
            mrpPaise: Number(fallback?.mrp_paise ?? 1000000000),
            packSizeBase: Number(fallback?.pack_size_base ?? product.pack_size_base),
            unitCostMicros: Number(fallback?.landed_cost_micros ?? 0),
          })
        }
        saleableAllocations = padded
      } else {
        saleableAllocations = planSaleAllocations(db, { storeId, productId: product.id, qtyBase: remainingToAllocate, businessDate: bizDate, explicit: item.lots })
      }
    }
    const allocations: SaleAllocation[] = [...reservationAllocations, ...saleableAllocations]
    const allocationSources: Array<'saleable' | 'reserved'> = [
      ...reservationAllocations.map(() => 'reserved' as const),
      ...saleableAllocations.map(() => 'saleable' as const),
    ]
    const requiresPrescription = rule.schedule === 'h' || rule.schedule === 'h1' || rule.prescription_required === 1
    const pricingAllocations: PricingAllocationInput[] = allocations.map((a) => ({
      lotId: a.lot.id,
      qtyBase: a.qtyBase,
      mrpPaise: a.mrpPaise,
      packSizeBase: a.packSizeBase,
      unitCostMicros: a.unitCostMicros,
    }))
    // STK-01 wholesale: the trade discount from the price rule is authorized like an offer
    // (excluded from cashier manual-discount thresholds), while any manual line discount still
    // counts. Free units add physical base/COGS only; gross remains rate × paid units.
    const ruleDiscount = wholesale && wholesale.ruleDiscountBp > 0 ? computeWholesaleRuleDiscount(wholesale.unitPricePaise, wholesale.paidQtyUnits, wholesale.ruleDiscountBp) : 0
    const pricingInput: PricingLineInput = {
      productId: product.id,
      unitCode: unit.code,
      qtyUnits: item.qtyUnits,
      qtyBase,
      unitFactor: unit.factor_to_base,
      freeQtyUnits: wholesale?.freeQtyUnits ?? 0,
      unitPricePaise: wholesale ? wholesale.unitPricePaise : item.unitPricePaise,
      discountPaise: wholesale ? (item.discountPaise ?? 0) + ruleDiscount : item.discountPaise,
      offerDiscountPaise: wholesale ? ruleDiscount : 0,
      allocations: pricingAllocations,
      rateBp: rule.gst_rate_bp,
      taxInclusive: Boolean(rule.tax_inclusive),
      interState,
      hsn: rule.hsn,
    }
    lines.push({
      index,
      product,
      unit,
      rule,
      allocations,
      allocationSources,
      reservationTake,
      qtyBase,
      requiresPrescription,
      h1: rule.schedule === 'h1',
      schedule: rule.schedule,
      pricingInput,
      wholesale,
    })
    pricingInputs.push(pricingInput)
  }
  const thresholds = thresholdsFromSettings(settings)
  // POS-11: price once with manual discounts to obtain each line's gross, evaluate the
  // effective-dated offer rules against that gross + the customer, then (if any offer
  // applies) add the authorized offer discount to the line discount and re-price through
  // the same priceBill engine. The offer portion is marked separately so cashier
  // threshold violations only count the manual (non-offer) discount.
  let offerEvaluation: OfferEvaluation
  let priced: PricedBill
  if (saleMode === 'wholesale') {
    // Wholesale: the wholesale rate basis + authorized trade discount were set per line above;
    // POS-11 retail offers are never evaluated and there is no second pricing pass.
    offerEvaluation = {
      mode: 'selected',
      offerIds: [],
      applied: [],
      available: [],
      rejected: [],
      lineDiscounts: lines.map(() => 0),
      totalOfferDiscountPaise: 0,
      businessDate: bizDate,
      hasIneligibleSelection: false,
    }
    priced = priceBill({ lines: pricingInputs, billDiscountPaise: 0, roundOff: input.roundOff ?? false, thresholds })
  } else {
    const basePriced = priceBill({ lines: pricingInputs, billDiscountPaise: input.billDiscountPaise ?? 0, roundOff: input.roundOff ?? false, thresholds })
    offerEvaluation = evaluateOffersForSale(ctx, {
      bizDate,
      customerRow: resolved.customerRow,
      customerId: resolved.customerId,
      offerIds: input.offerIds,
      lines: lines.map((line, index) => ({
        index,
        productId: line.product.id,
        productName: line.product.name,
        category: (line.product as { category?: string | null }).category ?? null,
        schedule: line.rule.schedule,
        requiresPrescription: line.requiresPrescription,
        unitCode: line.unit.code,
        qtyUnits: input.items[index].qtyUnits,
        qtyBase: line.qtyBase,
        grossPaise: basePriced.lines[index].grossPaise,
        manualDiscountPaise: input.items[index].discountPaise ?? 0,
      })),
    })
    priced = basePriced
    if (offerEvaluation.totalOfferDiscountPaise > 0) {
      lines.forEach((line, index) => {
        const offerDisc = offerEvaluation.lineDiscounts[index] ?? 0
        if (offerDisc <= 0) return
        line.pricingInput.offerDiscountPaise = offerDisc
        line.pricingInput.discountPaise = (line.pricingInput.discountPaise ?? 0) + offerDisc
      })
      priced = priceBill({ lines: pricingInputs, billDiscountPaise: input.billDiscountPaise ?? 0, roundOff: input.roundOff ?? false, thresholds })
    }
  }
  const wholesalePolicyRow = saleMode === 'wholesale' ? getWholesaleSettingsRow(db, storeId) : undefined
  const wholesalePolicy = wholesalePolicyRow?.scheme_gst_policy ?? null
  const wholesalePolicyReference = wholesalePolicyRow?.policy_reference ?? null
  let shift: ShiftRow | null = null
  if (options.requireShift) shift = resolveOpenShift(db, storeId, ctx.actor.userId, input.shiftId)
  return {
    store,
    settings,
    businessDate: bizDate,
    customerId: resolved.customerId,
    customerRow: resolved.customerRow,
    customerSnapshot: resolved.snapshot,
    interState,
    shift,
    lines,
    priced,
    thresholds,
    linkedRequest: reservationPlan.linkedRequest,
    offerEvaluation,
    saleMode,
    wholesalePolicy,
    wholesalePolicyReference,
  }
}

interface RxConsumption {
  lineIndex: number
  prescriptionLineId: string
  qtyBase: number
  /** MD-06: set only when this sale line dispenses a verified replacement instead of the prescribed product. */
  substitutionId: string | null
  substitutedForProductId: string | null
}

interface RxPlan {
  prescription: PrescriptionRow | null
  consumptions: RxConsumption[]
}

/**
 * Resolve and validate the prescription gate for a sale (RX-02/RX-04 + MD-06).
 * Only prescription-required lines consume prescription lines; OTC lines on a
 * sale that links a prescription are left alone. A line can be dispensed up to
 * `authorized_qty_base * (1 + refills_allowed)` base units in total across
 * visits. Quantities are checked against the in-memory pending consumption so
 * two lines in one sale cannot exceed the same authorization.
 *
 * MD-06 substitution: a sale line whose product differs from the prescribed
 * product requires a verified `rx_substitutions` record for this prescription
 * and replacement product — documented prescriber approval + separate
 * pharmacist verification. Without it the dispense is blocked with
 * RX_SUBSTITUTION_NOT_APPROVED and the original prescription line is not
 * consumed. A verified substitution is re-validated at sale time (still exact
 * composition match, verified/permitted replacement, evidence present); the
 * original prescribed line is consumed and the sale line carries
 * substitution_id + substituted_for_product_id. Exact-product dispensing is
 * unchanged. Schedule X/NDPS and unverified classification remain blocked.
 */
function planPrescriptionConsumption(
  db: Db,
  storeId: string,
  prescriptionId: string | undefined,
  lines: PreparedLine[],
): RxPlan {
  // A line matching a verified substitution must consume the Rx even if the
  // replacement's effective rule changed after verification (defence in depth;
  // validation below re-checks schedule/prescription-required equivalence).
  const consuming = lines.filter(
    (l) => l.requiresPrescription || (Boolean(prescriptionId) && hasVerifiedSubstitutionForReplacement(db, storeId, prescriptionId as string, l.product.id)),
  )
  let rx: PrescriptionRow | null = null
  if (prescriptionId) {
    rx = (db.prepare('SELECT * FROM prescriptions WHERE id = ? AND store_id = ?').get(prescriptionId, storeId) as PrescriptionRow | undefined) ?? null
    if (!rx) throw notFound('Prescription')
    if (rx.status === 'rejected') throw conflict('RX_REJECTED', 'This prescription was rejected and cannot be dispensed', { prescriptionId: rx.id })
  }
  if (consuming.length === 0) return { prescription: rx, consumptions: [] }
  if (!rx) {
    throw conflict('RX_REQUIRED', 'A verified prescription is required for prescription-only items in this sale', {
      items: consuming.map((l) => ({ productId: l.product.id, name: l.product.name, schedule: l.schedule })),
    })
  }
  if (!['verified', 'partially_fulfilled', 'fulfilled'].includes(rx.status)) {
    throw conflict('RX_VERIFICATION_REQUIRED', 'The prescription has not been verified by a pharmacist', {
      prescriptionId: rx.id,
      status: rx.status,
    })
  }
  const bd = (db.prepare('SELECT business_date FROM stores WHERE id = ?').get(storeId) as { business_date: string } | undefined)?.business_date ?? new Date().toISOString().slice(0, 10)
  const rxLines = db.prepare('SELECT * FROM prescription_lines WHERE prescription_id = ? ORDER BY rowid').all(rx.id) as unknown as PrescriptionLineRow[]
  const verifiedMatched = rxLines.filter((l) => l.match_status === 'matched' && l.verified_at)
  const pending = new Map<string, number>()
  const consumptions: RxConsumption[] = []
  for (const line of consuming) {
    // 1) Exact prescribed product (existing behaviour, no substitution reference).
    let chosen: PrescriptionLineRow | null = null
    for (const rl of verifiedMatched) {
      if (rl.product_id !== line.product.id) continue
      const remaining = rxLineRemainingQty(rl) - (pending.get(rl.id) ?? 0)
      if (remaining > 0) {
        chosen = rl
        break
      }
    }
    const productLines = rxLines.filter((l) => l.product_id === line.product.id)
    if (chosen) {
      const remaining = rxLineRemainingQty(chosen) - (pending.get(chosen.id) ?? 0)
      if (remaining < line.qtyBase) {
        throw conflict('RX_QUANTITY_EXCEEDED', `Only ${Math.max(0, remaining)} base units remain authorized for "${line.product.name}"`, {
          prescriptionId: rx.id,
          productId: line.product.id,
          prescriptionLineId: chosen.id,
          remainingQtyBase: Math.max(0, remaining),
          requestedQtyBase: line.qtyBase,
        })
      }
      pending.set(chosen.id, (pending.get(chosen.id) ?? 0) + line.qtyBase)
      consumptions.push({ lineIndex: line.index, prescriptionLineId: chosen.id, qtyBase: line.qtyBase, substitutionId: null, substitutedForProductId: null })
      continue
    }
    if (productLines.length > 0) {
      if (productLines.every((l) => !l.verified_at || l.match_status !== 'matched')) {
        throw conflict('RX_VERIFICATION_REQUIRED', `The prescription line for "${line.product.name}" has not been verified by a pharmacist`, {
          prescriptionId: rx.id,
          productId: line.product.id,
          lineIds: productLines.map((l) => l.id),
          matchStatuses: productLines.map((l) => l.match_status),
        })
      }
      let remaining = 0
      let bestLineId: string | null = null
      for (const rl of verifiedMatched) {
        if (rl.product_id !== line.product.id) continue
        const rem = rxLineRemainingQty(rl) - (pending.get(rl.id) ?? 0)
        if (bestLineId === null || rem > remaining) {
          remaining = rem
          bestLineId = rl.id
        }
      }
      throw conflict('RX_QUANTITY_EXCEEDED', `Only ${Math.max(0, remaining)} base units remain authorized for "${line.product.name}"`, {
        prescriptionId: rx.id,
        productId: line.product.id,
        prescriptionLineId: bestLineId,
        remainingQtyBase: Math.max(0, remaining),
        requestedQtyBase: line.qtyBase,
      })
    }

    // 2) Verified replacement: prescriber-approved + pharmacist-verified substitution.
    const verifiedSubs = listVerifiedSubstitutionsForSale(db, storeId, rx.id, line.product.id)
    if (verifiedSubs.length > 0) {
      let best: { sub: RxSubstitutionRow; line: PrescriptionLineRow; remaining: number } | null = null
      let invalid: { sub: RxSubstitutionRow; blockers: Array<{ code: string; message: string }> } | null = null
      for (const sub of verifiedSubs) {
        const validity = validateSubstitutionForSale(db, storeId, sub, bd)
        if (!validity.ok) {
          invalid = { sub, blockers: validity.blockers }
          continue
        }
        const originalLine = verifiedMatched.find((rl) => rl.id === sub.prescription_line_id && rl.product_id === sub.original_product_id && rxLineRemainingQty(rl) - (pending.get(rl.id) ?? 0) > 0)
        if (!originalLine) continue
        const remaining = rxLineRemainingQty(originalLine) - (pending.get(originalLine.id) ?? 0)
        if (remaining >= line.qtyBase) {
          best = { sub, line: originalLine, remaining }
          break
        }
        if (!best || remaining > best.remaining) best = { sub, line: originalLine, remaining }
      }
      if (best) {
        if (best.remaining < line.qtyBase) {
          throw conflict('RX_QUANTITY_EXCEEDED', `Only ${Math.max(0, best.remaining)} base units remain authorized for the prescribed product ("${best.sub.original_product_id === line.product.id ? line.product.name : 'original Rx product'}")`, {
            prescriptionId: rx.id,
            productId: line.product.id,
            originalProductId: best.sub.original_product_id,
            prescriptionLineId: best.line.id,
            substitutionId: best.sub.id,
            remainingQtyBase: Math.max(0, best.remaining),
            requestedQtyBase: line.qtyBase,
          })
        }
        pending.set(best.line.id, (pending.get(best.line.id) ?? 0) + line.qtyBase)
        consumptions.push({
          lineIndex: line.index,
          prescriptionLineId: best.line.id,
          qtyBase: line.qtyBase,
          substitutionId: best.sub.id,
          substitutedForProductId: best.sub.original_product_id,
        })
        continue
      }
      if (invalid) {
        throw conflict('RX_SUBSTITUTION_NOT_APPROVED', `The recorded Rx substitution is no longer valid: ${invalid.blockers.map((b) => b.message).join(' ')}`, {
          prescriptionId: rx.id,
          originalProductId: invalid.sub.original_product_id,
          replacementProductId: line.product.id,
          prescriptionLineId: invalid.sub.prescription_line_id,
          substitutionId: invalid.sub.id,
          substitutionStatus: invalid.sub.status,
          reason: 'SUBSTITUTION_NO_LONGER_VALID',
          blockers: invalid.blockers,
        })
      }
      const subLines = verifiedSubs.map((sub) => rxLines.find((l) => l.id === sub.prescription_line_id)).filter((l): l is PrescriptionLineRow => Boolean(l))
      if (subLines.length > 0 && subLines.every((l) => !l.verified_at || l.match_status !== 'matched')) {
        throw conflict('RX_VERIFICATION_REQUIRED', `The original prescription line for the substitute "${line.product.name}" has not been verified by a pharmacist`, {
          prescriptionId: rx.id,
          productId: line.product.id,
          lineIds: subLines.map((l) => l.id),
          matchStatuses: subLines.map((l) => l.match_status),
        })
      }
      let remaining = 0
      let bestLineId: string | null = null
      for (const sub of verifiedSubs) {
        const rl = verifiedMatched.find((l) => l.id === sub.prescription_line_id)
        if (!rl) continue
        const rem = rxLineRemainingQty(rl) - (pending.get(rl.id) ?? 0)
        if (bestLineId === null || rem > remaining) {
          remaining = rem
          bestLineId = rl.id
        }
      }
      throw conflict('RX_QUANTITY_EXCEEDED', `Only ${Math.max(0, remaining)} base units remain authorized for "${line.product.name}" via the verified substitution`, {
        prescriptionId: rx.id,
        productId: line.product.id,
        prescriptionLineId: bestLineId,
        substitutionId: verifiedSubs[0]?.id ?? null,
        remainingQtyBase: Math.max(0, remaining),
        requestedQtyBase: line.qtyBase,
      })
    }

    // 3) No exact product authorization and no verified substitution. If this
    // product is an exact composition alternative to a prescribed line, give the
    // specific substitution-approval block (and preserve unverified-line gates);
    // otherwise keep the original RX_LINE_MISMATCH.
    const original = rxLines.find((l) => productsCompositionEquivalent(db, storeId, l.product_id, line.product.id))
    if (original) {
      if (!original.verified_at || original.match_status !== 'matched') {
        throw conflict('RX_VERIFICATION_REQUIRED', `The prescription line for the original product has not been verified by a pharmacist`, {
          prescriptionId: rx.id,
          productId: line.product.id,
          originalProductId: original.product_id,
          lineIds: [original.id],
          matchStatuses: [original.match_status],
        })
      }
      const latest = latestSubstitutionForSale(db, storeId, rx.id, line.product.id)
      const reason = !latest
        ? 'NO_SUBSTITUTION_REQUEST'
        : latest.status === 'requested'
          ? 'PRESCRIBER_APPROVAL_MISSING'
          : latest.status === 'prescriber_approved'
            ? 'PHARMACIST_VERIFICATION_MISSING'
            : latest.status === 'rejected'
              ? 'SUBSTITUTION_REJECTED'
              : 'NO_APPROVED_SUBSTITUTION'
      const requiredSteps =
        latest?.status === 'prescriber_approved'
          ? ['pharmacist_verification']
          : latest?.status === 'requested'
            ? ['prescriber_approval', 'pharmacist_verification']
            : ['request_substitution', 'prescriber_approval', 'pharmacist_verification']
      throw conflict('RX_SUBSTITUTION_NOT_APPROVED', `"${line.product.name}" is a same-composition alternative to the prescribed product, but this prescription does not authorize dispensing it. Document prescriber approval and complete pharmacist verification for the chosen product before dispensing.`, {
        prescriptionId: rx.id,
        originalProductId: original.product_id,
        replacementProductId: line.product.id,
        prescriptionLineId: original.id,
        substitutionId: latest?.id ?? null,
        substitutionStatus: latest?.status ?? null,
        reason,
        requiredSteps,
      })
    }
    throw conflict('RX_LINE_MISMATCH', `The prescription does not authorize "${line.product.name}"`, {
      prescriptionId: rx.id,
      productId: line.product.id,
      requestedQtyBase: line.qtyBase,
    })
  }
  return { prescription: rx, consumptions }
}

// ───────────────────────────────── Tenders ──────────────────────────────────

interface PreparedTender {
  mode: 'cash' | 'upi' | 'card' | 'credit'
  amountPaise: number
  tenderedPaise: number
  changePaise: number
  reference: string | null
  status: 'confirmed' | 'pending'
}

function prepareTenders(
  db: Db,
  storeId: string,
  tenders: SaleRequest['tenders'],
  saleTotalPaise: number,
  customerId: string | null,
  customerRow: CustomerRow | null,
  /**
   * Trusted, server-internal cap (paise) on how much of a `credit` tender may be
   * covered by an existing prepaid customer advance. Only the staff-order
   * completion path supplies this, and only up to that order's own unapplied
   * deposit; the public sale API never accepts a client value. Default 0 keeps
   * the normal approved-credit-limit rules for every other credit sale.
   */
  advanceCreditCoverLimitPaise = 0,
): PreparedTender[] {
  if (!tenders || tenders.length === 0) throw badRequest('TENDERS_REQUIRED', 'Explicit tender allocations are required to post a sale')
  const seenRefs = new Set<string>()
  const prepared: PreparedTender[] = []
  let total = 0
  for (const t of tenders) {
    if (!Number.isInteger(t.amountPaise) || t.amountPaise <= 0) throw badRequest('INVALID_TENDER', 'Tender amount must be a positive integer paise amount')
    total += t.amountPaise
    const reference = t.reference?.trim() ? t.reference.trim() : null
    if (reference) {
      if (seenRefs.has(reference)) throw badRequest('DUPLICATE_TENDER_REFERENCE', 'A payment reference can appear only once in a sale', { reference })
      seenRefs.add(reference)
    }
    let tenderedPaise = t.amountPaise
    let changePaise = 0
    let status: 'confirmed' | 'pending'
    if (t.mode === 'cash') {
      if (t.status !== undefined && t.status !== 'confirmed') {
        throw badRequest('INVALID_TENDER_STATUS', 'Cash tenders are recorded as confirmed', { mode: 'cash', status: t.status })
      }
      status = 'confirmed'
      tenderedPaise = t.tenderedPaise ?? t.amountPaise
      if (!Number.isInteger(tenderedPaise) || tenderedPaise < t.amountPaise) {
        throw badRequest('INSUFFICIENT_CASH_TENDERED', 'Cash tendered cannot be less than the cash amount allocated to the bill', {
          amountPaise: t.amountPaise,
          tenderedPaise: t.tenderedPaise ?? null,
        })
      }
      changePaise = tenderedPaise - t.amountPaise
    } else if (t.mode === 'upi' || t.mode === 'card') {
      status = t.status ?? 'pending'
      if (t.tenderedPaise !== undefined && t.tenderedPaise !== t.amountPaise) {
        throw badRequest('INVALID_TENDER', 'Only cash tenders can be over-tendered; digital tenders must equal their allocation', {
          mode: t.mode,
          amountPaise: t.amountPaise,
          tenderedPaise: t.tenderedPaise,
        })
      }
    } else {
      // credit
      if (t.status !== undefined && t.status !== 'confirmed') {
        throw badRequest('INVALID_TENDER_STATUS', 'Credit tenders are recorded as confirmed receivables', { mode: 'credit', status: t.status })
      }
      if (t.tenderedPaise !== undefined && t.tenderedPaise !== t.amountPaise) {
        throw badRequest('INVALID_TENDER', 'Credit tenders cannot be over-tendered', { mode: 'credit' })
      }
      status = 'confirmed'
    }
    if (reference) {
      const existing = db
        .prepare(
          `SELECT t.id AS tender_id, s.invoice_no FROM tenders t JOIN sales s ON s.id = t.sale_id
           WHERE s.store_id = ? AND t.reference = ? AND t.status IN ('pending','confirmed') AND s.status = 'posted' LIMIT 1`,
        )
        .get(storeId, reference) as { tender_id: string; invoice_no: string } | undefined
      if (existing) {
        throw conflict('DUPLICATE_TENDER_REFERENCE', 'This payment reference is already attached to another posted sale', {
          reference,
          invoiceNo: existing.invoice_no,
        })
      }
    }
    prepared.push({ mode: t.mode, amountPaise: t.amountPaise, tenderedPaise, changePaise, reference, status })
  }
  if (total !== saleTotalPaise) {
    throw badRequest('TENDER_MISMATCH', 'Tender allocations must add up to the invoice total', {
      totalPaise: saleTotalPaise,
      tenderedPaise: total,
      shortfallPaise: Math.max(0, saleTotalPaise - total),
      excessPaise: Math.max(0, total - saleTotalPaise),
    })
  }
  const creditTotal = prepared.filter((t) => t.mode === 'credit').reduce((s, t) => s + t.amountPaise, 0)
  if (creditTotal > 0) {
    if (!customerId || !customerRow) {
      throw conflict('CREDIT_CUSTOMER_REQUIRED', 'A credit sale requires a saved customer with an approved credit limit', { creditTotalPaise: creditTotal })
    }
    const outstandingRow = db
      .prepare("SELECT COALESCE(SUM(amount_paise), 0) AS total FROM ledger_entries WHERE store_id = ? AND party_type = 'customer' AND party_id = ?")
      .get(storeId, customerRow.id) as { total: number }
    const outstanding = Number(outstandingRow.total ?? 0)
    // A prepaid customer advance (negative ledger balance) can cover a credit tender ONLY
    // for the trusted staff-order completion path: the order's unapplied deposit is added
    // as a credit tender for the applied amount and immediately allocated to the new
    // invoice's ledger entry. `advanceCreditCoverLimitPaise` is server-internal and capped
    // at that order's own deposit; regular POS credit sales pass 0 and keep the unchanged
    // approved-credit-limit checks even when the customer happens to hold an advance (so
    // an advance is never silently netted against an unallocated credit sale).
    const advanceCoverPaise = Math.min(creditTotal, Math.min(Math.max(0, -outstanding), Math.max(0, advanceCreditCoverLimitPaise)))
    const unsecuredCreditPaise = Math.max(0, creditTotal - advanceCoverPaise)
    if (unsecuredCreditPaise > 0) {
      if (customerRow.credit_limit_paise <= 0) {
        throw conflict('CREDIT_NOT_ALLOWED', 'This customer has no approved credit limit', {
          customerId: customerRow.id,
          creditTotalPaise: creditTotal,
          advanceCoverPaise,
          unsecuredCreditPaise,
        })
      }
      if (outstanding + creditTotal > customerRow.credit_limit_paise) {
        throw conflict('CREDIT_LIMIT_EXCEEDED', 'The credit sale exceeds the customer credit limit', {
          customerId: customerRow.id,
          creditLimitPaise: customerRow.credit_limit_paise,
          outstandingPaise: outstanding,
          creditTotalPaise: creditTotal,
          advanceCoverPaise,
          unsecuredCreditPaise,
          availablePaise: Math.max(0, customerRow.credit_limit_paise - outstanding),
        })
      }
    }
  }
  return prepared
}

// ──────────────────────────────── Post sale ─────────────────────────────────

interface PostSaleOptions {
  sourceDraftId?: string
  /** Internal only: advance-covered credit cap for staff-order deposit application (never from a request body). */
  advanceCreditCoverPaise?: number
}

/**
 * Post a sale inside the caller's transaction. Public callers use `createSale`
 * (idempotency wrapper); the draft-post path calls this directly from inside
 * its own idempotency wrapper so sale + draft state share one transaction.
 */
function postSale(ctx: ServiceContext, input: SaleRequest, options: PostSaleOptions = {}): SaleView & { warnings: SaleWarning[] } {
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const now = ctx.now()
  const nowStr = now.toISOString()
  const prep = prepareSale(ctx, input, { requireShift: true })
  const bizDate = prep.businessDate
  const actor = ctx.actor

  if (prep.priced.discountViolations.length > 0 && !actor.permissions.has('sale.discount.override')) {
    throw new AppError(403, 'DISCOUNT_THRESHOLD_EXCEEDED', 'Discount exceeds the limit allowed for your role; ask an owner to approve', {
      violations: prep.priced.discountViolations,
      thresholds: prep.thresholds,
    })
  }
  if (prep.priced.warnings.length > 0 && prep.settings['sales.blockBelowCost'] === true && !actor.permissions.has('sale.discount.override')) {
    throw conflict('BELOW_COST_BLOCKED', 'This sale is below landed cost and store policy blocks below-cost sales', {
      warnings: prep.priced.warnings,
    })
  }

  const rxPlan = planPrescriptionConsumption(db, storeId, input.prescriptionId, prep.lines)
  const tenders = prepareTenders(
    db,
    storeId,
    input.tenders,
    prep.priced.totals.totalPaise,
    prep.customerId,
    prep.customerRow,
    options.advanceCreditCoverPaise ?? 0,
  )

  // ── Header, lines, lot allocations, movements, tenders, register, audit ──
  const saleId = newId()
  const invoice = allocateInvoiceNumber(db, storeId, bizDate)
  const seller = sellerSnapshot(db, storeId)
  db.prepare(
    `INSERT INTO sales(id, store_id, invoice_series, invoice_number, invoice_no, status, business_date, sold_at, customer_id, customer_snapshot_json,
       seller_snapshot_json, shift_id, prescription_id, gross_paise, discount_paise, taxable_paise, cgst_paise, sgst_paise, igst_paise, roundoff_paise,
       total_paise, cogs_paise, notes, created_by, created_at, idempotency_key, source_draft_id, customer_request_id,
       sale_mode, wholesale_policy, wholesale_policy_reference)
     VALUES (?, ?, ?, ?, ?, 'posted', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    saleId,
    storeId,
    invoice.seriesCode,
    invoice.invoiceNumber,
    invoice.invoiceNo,
    bizDate,
    nowStr,
    prep.customerId,
    toJson(prep.customerSnapshot),
    toJson(seller),
    prep.shift?.id ?? null,
    rxPlan.prescription?.id ?? null,
    prep.priced.totals.grossPaise,
    prep.priced.totals.discountPaise,
    prep.priced.totals.taxablePaise,
    prep.priced.totals.cgstPaise,
    prep.priced.totals.sgstPaise,
    prep.priced.totals.igstPaise,
    prep.priced.totals.roundoffPaise,
    prep.priced.totals.totalPaise,
    prep.priced.totals.cogsPaise,
    input.notes ?? null,
    actor.userId,
    nowStr,
    input.idempotencyKey,
    options.sourceDraftId ?? null,
    prep.linkedRequest?.id ?? null,
    prep.saleMode,
    prep.wholesalePolicy,
    prep.wholesalePolicyReference,
  )

  const consumptionByIndex = new Map<number, RxConsumption>()
  for (const c of rxPlan.consumptions) consumptionByIndex.set(c.lineIndex, c)
  const saleLineIds: string[] = []

  prep.lines.forEach((line, i) => {
    const pricedLine = prep.priced.lines[i]
    if (!pricedLine) throw new Error('Internal pricing mismatch: missing priced line')
    const consumption = consumptionByIndex.get(line.index)
    const saleLineId = newId()
    saleLineIds.push(saleLineId)
    const snapshot = {
      id: line.product.id,
      skuCode: line.product.sku_code,
      name: line.product.name,
      brand: line.product.brand,
      genericName: line.product.generic_name,
      strength: line.product.strength,
      dosageForm: line.product.dosage_form,
      manufacturer: line.product.manufacturer,
      packSizeBase: line.product.pack_size_base,
      packLabel: line.product.pack_label,
      baseUnitLabel: line.product.base_unit_label,
      unitLabel: line.unit.label,
      splittable: Boolean(line.product.splittable),
      hsn: line.rule.hsn,
      schedule: line.rule.schedule,
    }
    db.prepare(
      `INSERT INTO sale_lines(id, sale_id, line_no, product_id, product_snapshot_json, unit_code, qty_units, qty_base, unit_mrp_paise, unit_price_paise,
         gross_paise, discount_paise, offer_discount_paise, taxable_paise, tax_rate_bp, tax_inclusive, cgst_paise, sgst_paise, igst_paise, line_total_paise, cogs_paise,
         hsn, schedule, prescription_line_id, substitution_id, substituted_for_product_id,
         paid_qty_units, free_qty_units, paid_qty_base, free_qty_base, price_basis, price_rule_id, price_rule_code, price_rule_name,
         price_rule_rate_paise, price_rule_rate_unit, price_rule_discount_bp, trade_scheme_id, trade_scheme_code, trade_scheme_name,
         scheme_gst_policy, override_reason, override_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      saleLineId,
      saleId,
      i + 1,
      line.product.id,
      toJson(snapshot),
      line.unit.code,
      pricedLine.qtyUnits,
      pricedLine.qtyBase,
      pricedLine.unitMrpPaise,
      pricedLine.unitPricePaise,
      pricedLine.grossPaise,
      pricedLine.discountPaise,
      pricedLine.offerDiscountPaise,
      pricedLine.taxablePaise,
      pricedLine.taxRateBp,
      pricedLine.taxInclusive ? 1 : 0,
      pricedLine.cgstPaise,
      pricedLine.sgstPaise,
      pricedLine.igstPaise,
      pricedLine.lineTotalPaise,
      pricedLine.cogsPaise,
      pricedLine.hsn,
      line.schedule,
      consumption?.prescriptionLineId ?? null,
      consumption?.substitutionId ?? null,
      consumption?.substitutedForProductId ?? null,
      // STK-01 wholesale snapshots (retail lines: paid = qty, free = 0, null basis/rule/scheme/override).
      line.wholesale ? line.wholesale.paidQtyUnits : pricedLine.qtyUnits,
      line.wholesale?.freeQtyUnits ?? 0,
      line.wholesale ? line.wholesale.paidQtyBase : pricedLine.qtyBase,
      line.wholesale?.freeQtyBase ?? 0,
      line.wholesale ? line.wholesale.basis : null,
      line.wholesale?.rule?.id ?? null,
      line.wholesale?.rule?.code ?? null,
      line.wholesale?.rule?.name ?? null,
      line.wholesale?.rule?.ratePaise ?? null,
      line.wholesale?.rule?.rateUnitCode ?? null,
      line.wholesale?.rule?.discountBp ?? null,
      line.wholesale?.scheme?.id ?? null,
      line.wholesale?.scheme?.code ?? null,
      line.wholesale?.scheme?.name ?? null,
      line.wholesale ? line.wholesale.policy : null,
      line.wholesale?.override?.reason ?? null,
      line.wholesale?.override?.by ?? null,
      nowStr,
    )
    const lineGroupId = newId()
    for (let allocIndex = 0; allocIndex < pricedLine.allocations.length; allocIndex++) {
      const alloc = pricedLine.allocations[allocIndex]
      db.prepare(
        `INSERT INTO sale_line_lots(id, sale_line_id, sale_id, lot_id, product_id, qty_base, unit_cost_micros, cogs_paise, mrp_snapshot_paise, expiry_snapshot, batch_snapshot, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        newId(),
        saleLineId,
        saleId,
        alloc.lotId,
        line.product.id,
        alloc.qtyBase,
        alloc.unitCostMicros,
        alloc.cogsPaise,
        alloc.mrpPaise,
        line.allocations.find((a) => a.lot.id === alloc.lotId)?.lot.expiry_date ?? null,
        line.allocations.find((a) => a.lot.id === alloc.lotId)?.lot.batch_no ?? null,
        nowStr,
      )
      // Reservation-backed slices were written out of the `reserved` state; the rest from saleable.
      // (A reservation row is only marked consumed after its reserved outflow is in the ledger.)
      appendStockMovement(db, {
        storeId,
        lotId: alloc.lotId,
        productId: line.product.id,
        movementGroupId: lineGroupId,
        type: 'sale',
        state: line.allocationSources[allocIndex] ?? 'saleable',
        qtyDelta: -alloc.qtyBase,
        sourceType: 'sale',
        sourceId: saleId,
        reason: `Sale ${invoice.invoiceNo}${line.allocationSources[allocIndex] === 'reserved' ? ' (reserved hold)' : ''}`,
        actorUserId: actor.userId,
        businessDate: bizDate,
        now,
      })
    }
  })

  // POS-11: persist the applied authorized offers (append-only snapshot with per-line
  // allocation & the "why" reason) inside the same transaction as the sale.
  for (const applied of prep.offerEvaluation.applied) {
    db.prepare(
      'INSERT INTO sale_offers(id, store_id, sale_id, offer_id, offer_code, offer_name, offer_kind, discount_paise, allocation_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(newId(), storeId, saleId, applied.offerId, applied.code, applied.name, applied.kind, applied.discountPaise, toJson({ why: applied.why, lines: applied.lines }), nowStr)
  }

  // ── Consume the reservations matched to this sale (CRM-02) ────────────────
  // The ledger outflows above already left the `reserved` state; now mark the matched
  // reservation rows consumed (or split off a consumed row and keep the active remainder),
  // then reconcile the linked customer request. Everything shares this transaction, so a
  // failure anywhere rolls the sale, ledger movements and reservation rows back together.
  const reservationTakes = prep.lines.flatMap((line) => line.reservationTake)
  const reservationConsumption = applyReservationConsumption(ctx, { saleId, takes: reservationTakes, now })
  let linkedRequestResult: ReturnType<typeof reconcileCustomerRequestAfterSale> | null = null
  if (prep.linkedRequest) {
    linkedRequestResult = reconcileCustomerRequestAfterSale(ctx, { requestId: prep.linkedRequest.id, saleId, now })
  }

  // STK-01: a manual wholesale rate override is a permissioned, traceable act — record one
  // audit event per overridden line (the immutable sale-line snapshot also carries the reason/by).
  for (const [i, line] of prep.lines.entries()) {
    if (!line.wholesale?.override) continue
    writeAudit(db, {
      storeId,
      actorUserId: actor.userId,
      action: 'wholesale.rate_overridden',
      entityType: 'sale',
      entityId: saleId,
      metadata: {
        invoiceNo: invoice.invoiceNo,
        lineNo: i + 1,
        productId: line.product.id,
        productName: line.product.name,
        unitCode: line.unit.code,
        basis: 'manual_override',
        manualRatePaise: line.wholesale.unitPricePaise,
        ruleId: line.wholesale.rule?.id ?? null,
        ruleCode: line.wholesale.rule?.code ?? null,
        ruleRatePaise: line.wholesale.rule?.ratePaise ?? null,
        overrideReason: line.wholesale.override.reason,
        overrideBy: line.wholesale.override.by,
      },
      now,
    })
  }

  // Tenders, cash movements and credit ledger.
  let cashConfirmedPaise = 0
  let creditPaise = 0
  for (const t of tenders) {
    const tenderId = newId()
    db.prepare(
      `INSERT INTO tenders(id, sale_id, mode, amount_paise, tendered_paise, change_paise, reference, status, provider_status, manually_confirmed_by, confirmed_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
    ).run(
      tenderId,
      saleId,
      t.mode,
      t.amountPaise,
      t.tenderedPaise,
      t.changePaise,
      t.reference,
      t.status,
      t.status === 'confirmed' ? actor.userId : null,
      t.status === 'confirmed' ? nowStr : null,
      nowStr,
    )
    db.prepare("INSERT INTO tender_events(id, tender_id, action, actor_user_id, note, created_at) VALUES (?, ?, 'recorded', ?, ?, ?)").run(
      newId(),
      tenderId,
      actor.userId,
      `Tender recorded as ${t.status}`,
      nowStr,
    )
    // SYS-16: a pending UPI/card tender leaves the counter immediately and the
    // external verification is a durable outbox row in this same transaction.
    // No network call happens here; the counter/cash/stock path is unaffected.
    if ((t.mode === 'upi' || t.mode === 'card') && t.status === 'pending') {
      enqueueOutboxOperation(db, {
        storeId,
        kind: 'digital_payment_verification',
        idempotencyKey: `payment-verify:${tenderId}`,
        payload: {
          tenderId,
          saleId,
          invoiceNo: invoice.invoiceNo,
          mode: t.mode,
          amountPaise: t.amountPaise,
          reference: t.reference ?? null,
        },
        sourceType: 'tender',
        sourceId: tenderId,
        sourceCreatedAt: nowStr,
        createdBy: actor.userId,
        actorUserId: actor.userId,
        now,
      })
    }
    if (t.mode === 'cash' && t.status === 'confirmed') {
      cashConfirmedPaise += t.amountPaise
      db.prepare(
        `INSERT INTO cash_movements(id, store_id, shift_id, type, amount_paise, reference_type, reference_id, note, created_by, created_at, business_date)
         VALUES (?, ?, ?, 'cash_sale', ?, 'sale', ?, ?, ?, ?, ?)`,
      ).run(newId(), storeId, prep.shift?.id ?? null, t.amountPaise, saleId, `Cash sale ${invoice.invoiceNo}`, actor.userId, nowStr, bizDate)
    }
    if (t.mode === 'credit' && t.status === 'confirmed') {
      creditPaise += t.amountPaise
      db.prepare(
        `INSERT INTO ledger_entries(id, store_id, party_type, party_id, entry_type, doc_type, doc_id, doc_no, doc_date, amount_paise, description, created_by, created_at)
         VALUES (?, ?, 'customer', ?, 'sale', 'sale', ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        newId(),
        storeId,
        prep.customerId!,
        saleId,
        invoice.invoiceNo,
        bizDate,
        t.amountPaise,
        `Credit sale ${invoice.invoiceNo}`,
        actor.userId,
        nowStr,
      )
    }
  }

  // Prescription fulfilment and H1 register entries (one row per H1 sale line).
  for (const c of rxPlan.consumptions) {
    const current = db.prepare('SELECT * FROM prescription_lines WHERE id = ?').get(c.prescriptionLineId) as PrescriptionLineRow | undefined
    if (!current) throw new Error('Internal error: prescription line disappeared during posting')
    const newFulfilled = current.fulfilled_qty_base + c.qtyBase
    const totalAuthorized = rxLineTotalAuthorized(current)
    const refillsUsed = Math.min(current.refills_allowed, Math.max(0, Math.ceil(newFulfilled / current.authorized_qty_base) - 1))
    db.prepare('UPDATE prescription_lines SET fulfilled_qty_base = ?, refills_used = ? WHERE id = ?').run(newFulfilled, refillsUsed, current.id)
    if (newFulfilled > totalAuthorized) {
      throw conflict('RX_QUANTITY_EXCEEDED', 'Dispensing would exceed the authorized prescription quantity', {
        prescriptionLineId: current.id,
        authorizedQtyBase: totalAuthorized,
        requestedQtyBase: newFulfilled,
      })
    }
    if (c.substitutionId) {
      const dispensedLine = prep.lines[c.lineIndex]
      writeAudit(db, {
        storeId,
        actorUserId: actor.userId,
        action: 'rx_substitution.dispensed',
        entityType: 'rx_substitution',
        entityId: c.substitutionId,
        after: {
          saleId,
          invoiceNo: invoice.invoiceNo,
          saleLineId: saleLineIds[c.lineIndex] ?? null,
          prescriptionId: rxPlan.prescription?.id ?? null,
          prescriptionLineId: c.prescriptionLineId,
          originalProductId: c.substitutedForProductId,
          replacementProductId: dispensedLine?.product.id ?? null,
          qtyBase: c.qtyBase,
        },
        now,
      })
    }
  }
  if (rxPlan.prescription && rxPlan.consumptions.length > 0) {
    const rxAll = db.prepare('SELECT * FROM prescription_lines WHERE prescription_id = ?').all(rxPlan.prescription.id) as unknown as PrescriptionLineRow[]
    const anyFulfilled = rxAll.some((l) => l.fulfilled_qty_base > 0)
    const allFulfilled = rxAll.length > 0 && rxAll.every((l) => l.fulfilled_qty_base >= rxLineTotalAuthorized(l))
    const status = allFulfilled ? 'fulfilled' : anyFulfilled ? 'partially_fulfilled' : rxPlan.prescription.status
    db.prepare('UPDATE prescriptions SET status = ?, updated_at = ? WHERE id = ?').run(status, nowStr, rxPlan.prescription.id)
  }
  for (const line of prep.lines) {
    if (!line.h1) continue
    const rx = rxPlan.prescription
    if (!rx) throw new Error('Internal error: H1 line posted without a prescription')
    const consumption = consumptionByIndex.get(line.index)
    if (!consumption) throw new Error('Internal error: H1 line posted without a verified prescription line')
    const saleLineId = saleLineIds[line.index]
    db.prepare(
      `INSERT INTO h1_register(id, store_id, sale_id, sale_line_id, entry_date, patient_name, patient_address, prescriber_name, prescriber_address,
         drug_name, strength, quantity_base, batch_no, invoice_no, prescription_ref, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      newId(),
      storeId,
      saleId,
      saleLineId,
      bizDate,
      rx.patient_name,
      rx.patient_address,
      rx.prescriber_name,
      rx.prescriber_address,
      line.product.name,
      line.product.strength,
      line.qtyBase,
      uniqueBatchNo(line.allocations),
      invoice.invoiceNo,
      rx.reference,
      nowStr,
    )
  }

  const warnings: SaleWarning[] = prep.priced.warnings.map((w) => ({ ...w }))
  for (const t of tenders) {
    if (t.status === 'pending') {
      warnings.push({
        code: 'PENDING_TENDER',
        message: `A ${t.mode.toUpperCase()} tender of ${t.amountPaise} paise is pending manual confirmation and is not counted as settled cash`,
        mode: t.mode,
        amountPaise: t.amountPaise,
      })
    }
  }

  writeAudit(db, {
    storeId,
    actorUserId: actor.userId,
    action: 'sale.posted',
    entityType: 'sale',
    entityId: saleId,
    after: {
      invoiceNo: invoice.invoiceNo,
      totalPaise: prep.priced.totals.totalPaise,
      grossPaise: prep.priced.totals.grossPaise,
      discountPaise: prep.priced.totals.discountPaise,
      taxablePaise: prep.priced.totals.taxablePaise,
      cgstPaise: prep.priced.totals.cgstPaise,
      sgstPaise: prep.priced.totals.sgstPaise,
      igstPaise: prep.priced.totals.igstPaise,
      roundoffPaise: prep.priced.totals.roundoffPaise,
      cogsPaise: prep.priced.totals.cogsPaise,
      offerDiscountPaise: prep.priced.totals.offerDiscountPaise,
      appliedOffers: prep.offerEvaluation.applied.map((a) => ({ offerId: a.offerId, code: a.code, name: a.name, discountPaise: a.discountPaise, lines: a.lines })),
      customerId: prep.customerId,
      shiftId: prep.shift?.id ?? null,
      prescriptionId: rxPlan.prescription?.id ?? null,
      sourceDraftId: options.sourceDraftId ?? null,
      customerRequestId: prep.linkedRequest?.id ?? null,
      saleMode: prep.saleMode,
      wholesalePolicy: prep.wholesalePolicy,
      wholesalePolicyReference: prep.wholesalePolicyReference,
      wholesaleLines: prep.lines
        .filter((l) => l.wholesale)
        .map((l) => ({
          lineNo: l.index + 1,
          productId: l.product.id,
          basis: l.wholesale!.basis,
          priceRuleId: l.wholesale!.rule?.id ?? null,
          priceRuleCode: l.wholesale!.rule?.code ?? null,
          unitPricePaise: l.wholesale!.unitPricePaise,
          paidQtyUnits: l.wholesale!.paidQtyUnits,
          freeQtyUnits: l.wholesale!.freeQtyUnits,
          paidQtyBase: l.wholesale!.paidQtyBase,
          freeQtyBase: l.wholesale!.freeQtyBase,
          tradeSchemeId: l.wholesale!.scheme?.id ?? null,
          tradeSchemeCode: l.wholesale!.scheme?.code ?? null,
          schemeGstPolicy: l.wholesale!.policy,
          overrideReason: l.wholesale!.override?.reason ?? null,
        })),
    },
    metadata: {
      warnings,
      customerRequestId: prep.linkedRequest?.id ?? null,
      reservationConsumption,
      linkedRequestResult,
      discountOverride:
        prep.priced.discountViolations.length > 0
          ? { by: actor.userId, violations: prep.priced.discountViolations }
          : undefined,
      cashConfirmedPaise,
      creditPaise,
      tenderSummary: tenders.map((t) => ({ mode: t.mode, amountPaise: t.amountPaise, status: t.status, reference: t.reference })),
    },
    now,
  })

  const view = buildSaleView(db, storeId, saleId)
  return { ...view, warnings }
}

/**
 * POST /api/sales — idempotent atomic sale posting.
 *
 * `options.advanceCreditCoverPaise` is server-internal (never read from the request
 * body): only staff-order completion passes it, capped at that order's own unapplied
 * deposit, so a prepaid advance can settle the advance-covered part of the invoice
 * without extending unsecured credit. All other callers get the normal credit-limit rules.
 */
export function createSale(
  ctx: ServiceContext,
  input: SaleRequest,
  options: { advanceCreditCoverPaise?: number } = {},
): SaleView & { warnings: SaleWarning[] } {
  assertPermission(ctx, 'sale.create')
  const { idempotencyKey, ...payload } = input
  return withIdempotentOperation(
    ctx.db,
    { storeId: ctx.actor.storeId, key: idempotencyKey, operationType: 'sale.post', payload: { sale: payload }, now: ctx.now() },
    () => postSale(ctx, input, { advanceCreditCoverPaise: options.advanceCreditCoverPaise ?? 0 }),
  )
}

/** POST /api/sales/quote — read-only preview of pricing, tax, stock and Rx gate. */
export function quoteSale(ctx: ServiceContext, input: SaleQuoteRequest, options: { allowShortage?: boolean } = {}): QuoteView {
  assertPermission(ctx, 'sale.create')
  const prep = prepareSale(ctx, input, { requireShift: false, allowShortage: options.allowShortage === true })
  let rx: QuoteRxStatus
  try {
    const plan = planPrescriptionConsumption(ctx.db, ctx.actor.storeId, input.prescriptionId, prep.lines)
    rx = {
      ok: true,
      prescriptionId: plan.prescription?.id ?? null,
      consumptions: plan.consumptions.map((c) => ({ lineIndex: c.lineIndex, prescriptionLineId: c.prescriptionLineId, qtyBase: c.qtyBase })),
      error: null,
    }
  } catch (error) {
    if (error instanceof AppError && (error.status === 409 || error.status === 404)) {
      rx = {
        ok: false,
        prescriptionId: input.prescriptionId ?? null,
        consumptions: [],
        error: { code: error.code, message: error.message, details: error.details ?? null },
      }
    } else {
      throw error
    }
  }
  return {
    businessDate: prep.businessDate,
    interState: prep.interState,
    customer: prep.customerSnapshot,
    customerId: prep.customerId,
    offers: prep.offerEvaluation,
    lines: prep.priced.lines.map((line, i) => ({
      index: i,
      productId: line.productId,
      name: prep.lines[i]?.product.name ?? null,
      unitCode: line.unitCode,
      qtyUnits: line.qtyUnits,
      qtyBase: line.qtyBase,
      freeQtyUnits: line.freeQtyUnits,
      paidQtyUnits: prep.lines[i]?.wholesale?.paidQtyUnits ?? line.qtyUnits,
      paidQtyBase: prep.lines[i]?.wholesale?.paidQtyBase ?? line.qtyBase,
      freeQtyBase: prep.lines[i]?.wholesale?.freeQtyBase ?? 0,
      unitMrpPaise: line.unitMrpPaise,
      unitPricePaise: line.unitPricePaise,
      priceOverridden: line.priceOverridden,
      grossPaise: line.grossPaise,
      discountPaise: line.discountPaise,
      offerDiscountPaise: line.offerDiscountPaise,
      taxablePaise: line.taxablePaise,
      taxRateBp: line.taxRateBp,
      taxInclusive: line.taxInclusive,
      cgstPaise: line.cgstPaise,
      sgstPaise: line.sgstPaise,
      igstPaise: line.igstPaise,
      lineTotalPaise: line.lineTotalPaise,
      cogsPaise: line.cogsPaise,
      hsn: line.hsn,
      schedule: prep.lines[i]?.schedule ?? null,
      requiresPrescription: prep.lines[i]?.requiresPrescription ?? false,
      h1: prep.lines[i]?.h1 ?? false,
      reservationQtyBase: prep.lines[i]?.reservationTake.reduce((sum, t) => sum + t.qtyBase, 0) ?? 0,
      lots: prep.lines[i]?.allocations.map((a, allocIndex) => ({
        lotId: a.lot.id,
        batchNo: a.lot.batch_no,
        expiryDate: a.lot.expiry_date,
        qtyBase: a.qtyBase,
        mrpPaise: a.mrpPaise,
        packSizeBase: a.packSizeBase,
        /** 'reserved' when this slice is consumed from a matched hold; 'saleable' otherwise. */
        state: prep.lines[i]?.allocationSources[allocIndex] ?? 'saleable',
      })),
    })),
    totals: prep.priced.totals,
    warnings: prep.priced.warnings,
    reservation: {
      linkedRequestId: prep.linkedRequest?.id ?? null,
      reservedQtyBase: prep.lines.reduce((sum, line) => sum + line.reservationTake.reduce((s, t) => s + t.qtyBase, 0), 0),
    },
    discount: {
      thresholds: prep.thresholds,
      violations: prep.priced.discountViolations,
      requiresOverride: prep.priced.discountViolations.length > 0 && !ctx.actor.permissions.has('sale.discount.override'),
      canOverride: ctx.actor.permissions.has('sale.discount.override'),
    },
    rx,
    wholesale: prep.saleMode === 'wholesale' ? quoteWholesaleView(ctx, prep) : null,
  }
}

function quoteWholesaleView(ctx: ServiceContext, prep: PreparedSale): QuoteWholesaleView {
  const policyView = getWholesalePolicyView(ctx)
  const lines = prep.lines.map((line, i) => {
    const w = line.wholesale!
    return {
      lineIndex: i,
      basis: w.basis,
      basisLabel: w.basisLabel,
      rule: w.rule
        ? {
            id: w.rule.id,
            code: w.rule.code,
            name: w.rule.name,
            basis: w.rule.basis,
            ratePaise: w.rule.ratePaise,
            rateUnitCode: w.rule.rateUnitCode,
            discountBp: w.rule.discountBp,
            priority: w.rule.priority,
            effectiveFrom: w.rule.effectiveFrom,
            effectiveTo: w.rule.effectiveTo,
          }
        : null,
      unitPricePaise: w.unitPricePaise,
      paidQtyUnits: w.paidQtyUnits,
      freeQtyUnits: w.freeQtyUnits,
      paidQtyBase: w.paidQtyBase,
      freeQtyBase: w.freeQtyBase,
      totalQtyBase: w.totalQtyBase,
      ruleDiscountPaise: w.ruleDiscountBp > 0 ? computeWholesaleRuleDiscount(w.unitPricePaise, w.paidQtyUnits, w.ruleDiscountBp) : 0,
      scheme: w.scheme ? { id: w.scheme.id, code: w.scheme.code, name: w.scheme.name, paidQtyUnits: w.scheme.paidQtyUnits, freeQtyUnits: w.scheme.freeQtyUnits, applyUnitCode: w.scheme.applyUnitCode } : null,
      eligibleSchemes: w.eligibleSchemes,
      override: w.override,
      why: w.why,
    }
  })
  return {
    saleMode: 'wholesale',
    policy: {
      configured: policyView.configured,
      schemeGstPolicy: policyView.schemeGstPolicy,
      policyReference: policyView.policyReference,
      message: policyView.message,
    },
    lines,
    totals: {
      billableQtyUnits: lines.reduce((n, l) => n + l.paidQtyUnits, 0),
      freeQtyUnits: lines.reduce((n, l) => n + l.freeQtyUnits, 0),
      totalPhysicalQtyBase: lines.reduce((n, l) => n + l.totalQtyBase, 0),
      billableQtyBase: lines.reduce((n, l) => n + l.paidQtyBase, 0),
      freeQtyBase: lines.reduce((n, l) => n + l.freeQtyBase, 0),
    },
  }
}

export interface SaleWarning {
  code: string
  message: string
  [key: string]: unknown
}

interface QuoteRxStatus {
  ok: boolean
  prescriptionId: string | null
  consumptions: Array<{ lineIndex: number; prescriptionLineId: string; qtyBase: number }>
  error: { code: string; message: string; details: unknown } | null
}

export interface QuoteView {
  businessDate: string
  interState: boolean
  customer: Record<string, unknown>
  customerId: string | null
  /** CRM-02 reservation preview: which request is linked and how many base units would come from held stock. */
  reservation: { linkedRequestId: string | null; reservedQtyBase: number }
  lines: Array<Record<string, unknown>>
  totals: PricedBill['totals']
  warnings: PricedBill['warnings']
  discount: {
    thresholds: PricingThresholds
    violations: DiscountViolation[]
    requiresOverride: boolean
    canOverride: boolean
  }
  rx: QuoteRxStatus
  /** POS-11: applied/available offers with per-line amounts and "why". */
  offers: OfferEvaluation
  /** STK-01: wholesale resolution (rules/basis, paid+free, eligible schemes, policy state); null for retail. */
  wholesale: QuoteWholesaleView | null
}

export interface QuoteWholesaleView {
  saleMode: 'wholesale'
  policy: {
    configured: boolean
    schemeGstPolicy: string | null
    policyReference: string | null
    message: string
  }
  lines: Array<{
    lineIndex: number
    basis: string
    basisLabel: string
    rule: { id: string; code: string; name: string; basis: string; ratePaise: number; rateUnitCode: string; discountBp: number; priority: number; effectiveFrom: string; effectiveTo: string | null } | null
    unitPricePaise: number
    paidQtyUnits: number
    freeQtyUnits: number
    paidQtyBase: number
    freeQtyBase: number
    totalQtyBase: number
    ruleDiscountPaise: number
    scheme: { id: string; code: string; name: string; paidQtyUnits: number; freeQtyUnits: number; applyUnitCode: string } | null
    eligibleSchemes: WholesaleEligibleSchemeView[]
    override: { reason: string; by: string } | null
    why: string
  }>
  totals: {
    billableQtyUnits: number
    freeQtyUnits: number
    totalPhysicalQtyBase: number
    billableQtyBase: number
    freeQtyBase: number
  }
}

// ───────────────────────────── Sale read views ──────────────────────────────

export interface SaleView {
  sale: Record<string, any>
  lines: Array<Record<string, any>>
  tenders: Array<Record<string, any>>
  returns: Array<Record<string, any>>
  void: Record<string, any> | null
  auditEvents: Array<Record<string, any>>
  printEvents: Array<Record<string, any>>
  /** POS-11 applied authorized offers (append-only snapshot; empty for historical sales). */
  offers: Array<Record<string, any>>
  /** POS-11 institutional quotation this invoice was converted from (if any). */
  quotation: { id: string; quoteNo: string; status: string } | null
  /** STK-01: explicit wholesale invoice summary; null for retail sales. */
  wholesale: { saleMode: 'wholesale'; policy: string | null; policyReference: string | null } | null
}

function parseSaleRow(row: SaleRow): Record<string, any> {
  return {
    ...row,
    customerSnapshot: fromJson<Record<string, unknown>>(row.customer_snapshot_json, {}),
    sellerSnapshot: fromJson<Record<string, unknown>>(row.seller_snapshot_json, {}),
  }
}

/** Assemble the full immutable sale detail used by responses and receipts. */
function buildSaleView(db: Db, storeId: string, saleId: string): SaleView {
  const sale = db.prepare('SELECT * FROM sales WHERE id = ? AND store_id = ?').get(saleId, storeId) as SaleRow | undefined
  if (!sale) throw notFound('Sale')
  const saleLines = db.prepare('SELECT * FROM sale_lines WHERE sale_id = ? ORDER BY line_no, id').all(saleId) as unknown as SaleLineRow[]
  const saleLots = db.prepare('SELECT * FROM sale_line_lots WHERE sale_id = ? ORDER BY rowid').all(saleId) as unknown as SaleLineLotRow[]
  // MD-06: retain invoice-safe substitution references (original request product + chosen product + approval document + verification).
  const substitutionEvidence = saleSubstitutionEvidence(db, storeId, saleLines.map((line) => line.substitution_id ?? '').filter((id) => id !== ''))
  const lines = saleLines.map((line) => ({
    ...line,
    product: fromJson<Record<string, unknown>>(line.product_snapshot_json, {}),
    lots: saleLots.filter((l) => l.sale_line_id === line.id),
    substitution: line.substitution_id ? substitutionEvidence.get(line.substitution_id) ?? null : null,
  }))
  const tenderRows = db.prepare('SELECT * FROM tenders WHERE sale_id = ? ORDER BY rowid').all(saleId) as unknown as TenderRow[]
  const tenders = tenderRows.map((t) => ({
    ...t,
    events: db.prepare('SELECT * FROM tender_events WHERE tender_id = ? ORDER BY rowid').all(t.id),
  }))
  const returnRows = db.prepare('SELECT id FROM sale_returns WHERE sale_id = ? AND store_id = ? ORDER BY rowid').all(saleId, storeId) as Array<{ id: string }>
  const returns = returnRows.map((r) => buildReturnView(db, storeId, r.id))
  const voidRow = db.prepare('SELECT * FROM sale_voids WHERE sale_id = ?').get(saleId) as Record<string, any> | undefined
  const auditEvents = db
    .prepare("SELECT * FROM audit_events WHERE store_id = ? AND entity_type = 'sale' AND entity_id = ? ORDER BY created_at, rowid")
    .all(storeId, saleId) as Array<Record<string, any>>
  const printEvents = db.prepare('SELECT * FROM print_events WHERE store_id = ? AND sale_id = ? ORDER BY created_at, rowid').all(storeId, saleId) as Array<Record<string, any>>
  const offerRows = db.prepare('SELECT * FROM sale_offers WHERE sale_id = ? AND store_id = ? ORDER BY rowid').all(saleId, storeId) as Array<Record<string, any>>
  const offers = offerRows.map((o) => ({ id: o.id, offerId: o.offer_id, code: o.offer_code, name: o.offer_name, kind: o.offer_kind, discountPaise: Number(o.discount_paise), ...fromJson<Record<string, unknown>>(o.allocation_json, {}) }))
  const quotationRow = sale.quotation_id
    ? (db.prepare('SELECT id, quote_no, status FROM quotations WHERE id = ? AND store_id = ?').get(sale.quotation_id, storeId) as { id: string; quote_no: string; status: string } | undefined)
    : undefined
  // Privacy boundary (reviewer note / architect question): the prescription
  // *reference* is intentionally exposed on the sale detail and printed on the
  // receipt — it is the invoice's prescription identifier and the cashier
  // entered it when capturing the Rx. Patient/prescriber names, addresses,
  // phone and the encrypted attachment remain hidden from non-`rx.read`
  // actors (see prescriptions.ts status-only projection); the receipt carries
  // only the reference, never patient/prescriber details.
  const rxRefRow = sale.prescription_id
    ? (db.prepare('SELECT reference FROM prescriptions WHERE id = ? AND store_id = ?').get(sale.prescription_id, storeId) as { reference: string | null } | undefined)
    : undefined
  return {
    sale: { ...parseSaleRow(sale), prescriptionReference: rxRefRow?.reference ?? null },
    lines,
    tenders,
    returns,
    void: voidRow ?? null,
    auditEvents,
    printEvents,
    offers,
    quotation: quotationRow ? { id: quotationRow.id, quoteNo: quotationRow.quote_no, status: quotationRow.status } : null,
    wholesale:
      sale.sale_mode === 'wholesale'
        ? { saleMode: 'wholesale' as const, policy: sale.wholesale_policy ?? null, policyReference: sale.wholesale_policy_reference ?? null }
        : null,
  }
}

export interface SaleListQuery {
  invoiceNo?: string
  date?: string
  from?: string
  to?: string
  customerId?: string
  status?: string
  operatorId?: string
  limit?: number
  offset?: number
}

/** GET /api/sales — filtered, paginated invoice history. */
export function listSales(ctx: ServiceContext, q: SaleListQuery = {}): { items: Array<Record<string, any>>; total: number; limit: number; offset: number } {
  requireAnyPermission(ctx, ['sale.create', 'sale.reprint', 'audit.read', 'report.audit'])
  const db = ctx.db
  const where: string[] = ['s.store_id = ?']
  const params: unknown[] = [ctx.actor.storeId]
  if (q.invoiceNo) {
    where.push("s.invoice_no LIKE ? ESCAPE '\\'")
    params.push(`%${q.invoiceNo.replace(/[\\%_]/g, '\\$&')}%`)
  }
  for (const key of ['date', 'from', 'to'] as const) {
    const value = q[key]
    if (!value) continue
    if (!isIsoDate(value)) throw badRequest('VALIDATION_ERROR', `${key} must be a real ISO date (YYYY-MM-DD)`)
  }
  if (q.date) {
    if (!isIsoDate(q.date)) throw badRequest('VALIDATION_ERROR', 'date must be a real ISO date (YYYY-MM-DD)')
    where.push('s.business_date = ?')
    params.push(q.date)
  }
  if (q.from) {
    where.push('s.business_date >= ?')
    params.push(q.from)
  }
  if (q.to) {
    where.push('s.business_date <= ?')
    params.push(q.to)
  }
  if (q.customerId) {
    where.push('s.customer_id = ?')
    params.push(q.customerId)
  }
  if (q.status) {
    if (!['posted', 'voided'].includes(q.status)) throw badRequest('VALIDATION_ERROR', 'status must be posted or voided')
    where.push('s.status = ?')
    params.push(q.status)
  }
  if (q.operatorId) {
    where.push('s.created_by = ?')
    params.push(q.operatorId)
  }
  const whereSql = where.join(' AND ')
  const total = (db.prepare(`SELECT COUNT(*) AS c FROM sales s WHERE ${whereSql}`).get(...(params as never[])) as { c: number }).c
  const { limit, offset } = pagination({ limit: q.limit, offset: q.offset })
  const rows = db
    .prepare(`SELECT s.* FROM sales s WHERE ${whereSql} ORDER BY s.sold_at DESC, s.invoice_number DESC, s.id DESC LIMIT ? OFFSET ?`)
    .all(...(params as never[]), limit, offset) as unknown as SaleRow[]
  const ids = rows.map((r) => r.id)
  const tenderRows = ids.length
    ? (db
        .prepare(
          `SELECT sale_id, mode, status, SUM(amount_paise) AS amount FROM tenders WHERE sale_id IN (${ids.map(() => '?').join(',')}) GROUP BY sale_id, mode, status`,
        )
        .all(...ids) as Array<{ sale_id: string; mode: string; status: string; amount: number }>)
    : []
  const items = rows.map((row) => {
    const tenders = tenderRows.filter((t) => t.sale_id === row.id)
    return {
      ...parseSaleRow(row),
      tenderSummary: {
        cashPaise: tenders.filter((t) => t.mode === 'cash' && t.status === 'confirmed').reduce((s, t) => s + Number(t.amount), 0),
        pendingPaise: tenders.filter((t) => t.status === 'pending').reduce((s, t) => s + Number(t.amount), 0),
      },
    }
  })
  return { items, total, limit, offset }
}

/** GET /api/sales/:id — sale detail with lines, lots, tenders, returns, void and events. */
export function getSale(ctx: ServiceContext, saleId: string): SaleView {
  requireAnyPermission(ctx, ['sale.create', 'sale.reprint', 'audit.read', 'report.audit'])
  return buildSaleView(ctx.db, ctx.actor.storeId, saleId)
}

// ────────────────────────────────── Void ────────────────────────────────────

/** POST /api/sales/:id/void — owner-only linked reversal (no prior returns). */
export function voidSale(ctx: ServiceContext, saleId: string, input: SaleVoidRequest): SaleView & { warnings: SaleWarning[] } {
  assertPermission(ctx, 'sale.void')
  const { idempotencyKey, ...rest } = input
  return withIdempotentOperation(
    ctx.db,
    { storeId: ctx.actor.storeId, key: idempotencyKey, operationType: 'sale.void', payload: { saleId, ...rest }, now: ctx.now() },
    () => postVoid(ctx, saleId, rest.reason),
  )
}

function postVoid(ctx: ServiceContext, saleId: string, reason: string): SaleView & { warnings: SaleWarning[] } {
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const now = ctx.now()
  const nowStr = now.toISOString()
  const bizDate = businessDate(ctx)
  const sale = db.prepare('SELECT * FROM sales WHERE id = ? AND store_id = ?').get(saleId, storeId) as SaleRow | undefined
  if (!sale) throw notFound('Sale')
  if (!reason || !reason.trim()) throw badRequest('VALIDATION_ERROR', 'A void reason is required')
  if (sale.status === 'voided') {
    throw conflict('ALREADY_VOIDED', 'This sale has already been voided', { saleId, voidedAt: sale.voided_at, voidedBy: sale.voided_by })
  }
  const returnCount = (db.prepare('SELECT COUNT(*) AS c FROM sale_returns WHERE sale_id = ?').get(saleId) as { c: number }).c
  if (returnCount > 0) {
    throw conflict('HAS_RETURNS', 'A sale with returns cannot be voided; reverse the remaining items through a sales return instead', {
      saleId,
      returnCount,
    })
  }
  // A cash refund must land in an open shift: finance computes expected drawer
  // cash strictly from `cash_movements.shift_id`, so a NULL-shift refund would
  // be invisible to FIN-01 and show a false variance. Reject before writing
  // anything (the whole void is rolled back if this throws). A sale with no
  // confirmed cash tender (UPI/card/credit only) can still be voided shiftless.
  const cashTenders = db.prepare("SELECT * FROM tenders WHERE sale_id = ? AND mode = 'cash' AND status = 'confirmed'").all(saleId) as unknown as TenderRow[]
  const cashRefundPaise = cashTenders.reduce((sum, t) => sum + t.amount_paise, 0)
  const openShift = cashRefundPaise > 0 ? findOpenShift(db, storeId, ctx.actor.userId) : undefined
  if (cashRefundPaise > 0 && !openShift) {
    throw conflict('NO_OPEN_SHIFT', 'Open a cash shift before voiding a sale with a confirmed cash tender', {
      saleId,
      invoiceNo: sale.invoice_no,
      cashRefundPaise,
    })
  }
  const voidId = newId()
  const voidNo = `VOID-${sale.invoice_no}`
  const saleLots = db.prepare('SELECT * FROM sale_line_lots WHERE sale_id = ? ORDER BY rowid').all(saleId) as unknown as SaleLineLotRow[]
  // INV-08: voiding adds stock directly back to saleable; a lot under an open cold-storage
  // excursion must not be restocked into saleable until the review dispositions that lot.
  const coldBlockedLotIds = [...new Set(saleLots.map((lot) => lot.lot_id))].filter((lotId) => lotHasPendingExcursion(db, lotId))
  if (coldBlockedLotIds.length > 0) {
    throw conflict('LOT_UNDER_EXCURSION_REVIEW', 'This sale cannot be voided while a lot it contains is under an open cold-storage excursion; disposition the review before voiding', {
      saleId,
      lots: coldBlockedLotIds.map((lotId) => ({ lotId, excursionIds: pendingExcursionIds(db, lotId) })),
    })
  }
  let restoredQtyBase = 0
  for (const lot of saleLots) {
    appendStockMovement(db, {
      storeId,
      lotId: lot.lot_id,
      productId: lot.product_id,
      movementGroupId: voidId,
      type: 'sale_void',
      state: 'saleable',
      qtyDelta: lot.qty_base,
      sourceType: 'sale_void',
      sourceId: voidId,
      reason: `Sale ${sale.invoice_no} voided: ${reason}`,
      actorUserId: ctx.actor.userId,
      businessDate: bizDate,
      now,
    })
    restoredQtyBase += lot.qty_base
  }
  // Persist the store business date of the void; the journal/reversal accounting date is clamped to
  // max(original sale business date, void business date) so a void can never be dated before its sale
  // (e.g. 00:30 IST is still the previous UTC day). FIN-06 B1/B3.
  const voidAccountingDate = bizDate >= sale.business_date ? bizDate : sale.business_date
  db.prepare('INSERT INTO sale_voids(id, sale_id, void_no, reason, refund_total_paise, created_by, created_at, business_date) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    voidId,
    saleId,
    voidNo,
    reason,
    sale.total_paise,
    ctx.actor.userId,
    nowStr,
    bizDate,
  )
  db.prepare('UPDATE sales SET status = ?, voided_at = ?, void_reason = ?, voided_by = ? WHERE id = ?').run('voided', nowStr, reason, ctx.actor.userId, saleId)

  // Reverse confirmed cash (the open shift was required above) and credit;
  // digital tender states are handled below.
  for (const t of cashTenders) {
    db.prepare(
      `INSERT INTO cash_movements(id, store_id, shift_id, type, amount_paise, reference_type, reference_id, note, created_by, created_at, business_date)
       VALUES (?, ?, ?, 'sale_void_refund', ?, 'sale_void', ?, ?, ?, ?, ?)`,
    ).run(newId(), storeId, openShift!.id, -t.amount_paise, voidId, `Cash refund — void ${sale.invoice_no}: ${reason}`, ctx.actor.userId, nowStr, voidAccountingDate)
  }
  // Digital tenders: a confirmed UPI/card payment is marked refunded (linked to the
  // void through a tender event); a still-pending one is marked failed. There is no
  // cash movement for either: digital money is never part of expected cash.
  const digitalTenders = db.prepare("SELECT * FROM tenders WHERE sale_id = ? AND mode IN ('upi','card') AND status IN ('pending','confirmed')").all(saleId) as unknown as TenderRow[]
  const digitalTenderReversals: Array<{ tenderId: string; mode: string; from: string; to: string; amountPaise: number }> = []
  for (const t of digitalTenders) {
    const nextStatus = t.status === 'confirmed' ? 'refunded' : 'failed'
    db.prepare('UPDATE tenders SET status = ?, provider_status = ? WHERE id = ?').run(nextStatus, 'sale_voided', t.id)
    db.prepare("INSERT INTO tender_events(id, tender_id, action, actor_user_id, note, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(
      newId(),
      t.id,
      nextStatus === 'refunded' ? 'refunded' : 'failed',
      ctx.actor.userId,
      `Sale ${sale.invoice_no} voided: ${reason}`,
      nowStr,
    )
    digitalTenderReversals.push({ tenderId: t.id, mode: t.mode, from: t.status, to: nextStatus, amountPaise: t.amount_paise })
    // SYS-16: a pending verification cannot outlive a voided sale; a confirmed
    // payment's verification record stays confirmed (void refunds are separate).
    syncDigitalPaymentOutboxOnTenderResolution(db, {
      storeId,
      tenderId: t.id,
      outcome: nextStatus === 'refunded' ? 'refunded' : 'failed',
      actorUserId: ctx.actor.userId,
      note: `Sale ${sale.invoice_no} voided: ${reason}`,
      now,
    })
  }
  const creditTenders = db.prepare("SELECT * FROM tenders WHERE sale_id = ? AND mode = 'credit' AND status = 'confirmed'").all(saleId) as unknown as TenderRow[]
  const creditReversedPaise = creditTenders.reduce((s, t) => s + t.amount_paise, 0)
  if (creditReversedPaise > 0) {
    if (!sale.customer_id) throw new Error('Internal error: credit tender without a customer on the sale')
    db.prepare(
      `INSERT INTO ledger_entries(id, store_id, party_type, party_id, entry_type, doc_type, doc_id, doc_no, doc_date, amount_paise, description, created_by, created_at)
       VALUES (?, ?, 'customer', ?, 'sale_void', 'sale_void', ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      newId(),
      storeId,
      sale.customer_id,
      voidId,
      voidNo,
      bizDate,
      -creditReversedPaise,
      `Void of invoice ${sale.invoice_no}: ${reason}`,
      ctx.actor.userId,
      nowStr,
    )
  }
  writeAudit(db, {
    storeId,
    actorUserId: ctx.actor.userId,
    action: 'sale.voided',
    entityType: 'sale',
    entityId: saleId,
    reason,
    before: { status: 'posted', invoiceNo: sale.invoice_no, totalPaise: sale.total_paise },
    after: { status: 'voided', invoiceNo: sale.invoice_no, voidId, voidNo, restoredQtyBase, cashRefundPaise, creditReversedPaise, digitalTenderReversals },
    metadata: { voidId, voidNo, restoredQtyBase, cashRefundPaise, creditReversedPaise, digitalTenderReversals },
    now,
  })
  const view = buildSaleView(db, storeId, saleId)
  return { ...view, warnings: [] }
}

// ─────────────────────── Manual tender confirmation ─────────────────────────

export interface TenderActionResult {
  tender: Record<string, any>
  events: Array<Record<string, any>>
  sale: { id: string; invoice_no: string; status: string; total_paise: number }
}

function loadTenderForAction(db: Db, storeId: string, tenderId: string): { tender: TenderRow; sale: SaleRow } {
  const tender = db
    .prepare('SELECT t.* FROM tenders t JOIN sales s ON s.id = t.sale_id WHERE t.id = ? AND s.store_id = ?')
    .get(tenderId, storeId) as TenderRow | undefined
  if (!tender) throw notFound('Tender')
  const sale = db.prepare('SELECT * FROM sales WHERE id = ? AND store_id = ?').get(tender.sale_id, storeId) as SaleRow | undefined
  if (!sale) throw notFound('Sale')
  return { tender, sale }
}

function tenderActionResult(db: Db, tenderId: string, sale: SaleRow): TenderActionResult {
  const tender = db.prepare('SELECT * FROM tenders WHERE id = ?').get(tenderId) as unknown as TenderRow
  const events = db.prepare('SELECT * FROM tender_events WHERE tender_id = ? ORDER BY rowid').all(tenderId) as Array<Record<string, any>>
  return {
    tender: { ...tender, events },
    events,
    sale: { id: sale.id, invoice_no: sale.invoice_no, status: sale.status, total_paise: sale.total_paise },
  }
}

/**
 * POST /api/tenders/:id/confirm — manually confirm a pending UPI/card tender.
 * Permission `payment.manage` (owner/cashier/accountant). Idempotent: confirming
 * an already-confirmed tender returns its current state without a new event or
 * audit row. A `reference` override is duplicate-checked against other open
 * (pending/confirmed) tenders on posted sales. No cash movement is created.
 */
export function confirmTender(ctx: ServiceContext, tenderId: string, input: TenderActionRequest = {}): TenderActionResult {
  assertPermission(ctx, 'payment.manage')
  return withImmediate(ctx.db, () => {
    const db = ctx.db
    const storeId = ctx.actor.storeId
    const { tender, sale } = loadTenderForAction(db, storeId, tenderId)
    if (tender.mode === 'cash' || tender.mode === 'credit') {
      throw conflict('TENDER_NOT_CONFIRMABLE', `A ${tender.mode} tender is already ${tender.status === 'confirmed' ? 'confirmed' : 'settled'} and cannot be manually confirmed`, {
        tenderId,
        mode: tender.mode,
        status: tender.status,
      })
    }
    if (sale.status === 'voided') throw conflict('SALE_VOIDED', 'A tender on a voided sale cannot be confirmed', { saleId: sale.id, invoiceNo: sale.invoice_no })
    if (tender.status === 'confirmed') return tenderActionResult(db, tenderId, sale)
    if (tender.status !== 'pending') {
      throw conflict('TENDER_NOT_CONFIRMABLE', `A ${tender.status} tender cannot be confirmed`, { tenderId, status: tender.status })
    }
    const now = ctx.now()
    const nowStr = now.toISOString()
    let reference = tender.reference
    if (input.reference !== undefined) {
      reference = input.reference?.trim() || null
      if (reference) {
        // SYS-16: also refuse a reference already recorded as another payment's confirmed
        // provider acknowledgement (outbox external_ref), not only another tender's reference.
        const dup = findPaymentReferenceConflict(db, { storeId, reference, tenderId })
        if (dup) {
          throw conflict('DUPLICATE_TENDER_REFERENCE', 'This payment reference is already attached to another posted sale', {
            reference,
            invoiceNo: dup.invoiceNo ?? null,
            ...(dup.outboxId ? { outboxId: dup.outboxId } : {}),
            ...(dup.tenderId ? { tenderId: dup.tenderId } : {}),
          })
        }
      }
    }
    db.prepare("UPDATE tenders SET status = 'confirmed', reference = ?, provider_status = 'manual_confirmed', manually_confirmed_by = ?, confirmed_at = ? WHERE id = ? AND status = 'pending'").run(
      reference,
      ctx.actor.userId,
      nowStr,
      tenderId,
    )
    db.prepare("INSERT INTO tender_events(id, tender_id, action, actor_user_id, note, created_at) VALUES (?, ?, 'confirmed', ?, ?, ?)").run(
      newId(),
      tenderId,
      ctx.actor.userId,
      input.note?.trim() || 'Manually confirmed',
      nowStr,
    )
    writeAudit(db, {
      storeId,
      actorUserId: ctx.actor.userId,
      action: 'tender.confirmed',
      entityType: 'tender',
      entityId: tenderId,
      before: { status: 'pending', reference: tender.reference },
      after: { status: 'confirmed', reference, saleId: sale.id, invoiceNo: sale.invoice_no, mode: tender.mode, amountPaise: tender.amount_paise },
      metadata: { note: input.note?.trim() || null },
      now,
    })
    // SYS-16: the manual confirmation is also the outbox acknowledgement, so a
    // later retry never calls the provider or duplicates the confirmation.
    syncDigitalPaymentOutboxOnTenderResolution(db, {
      storeId,
      tenderId,
      outcome: 'confirmed',
      actorUserId: ctx.actor.userId,
      externalRef: reference,
      note: input.note?.trim() || 'Manually confirmed at the counter',
      now,
    })
    return tenderActionResult(db, tenderId, sale)
  })
}

/**
 * POST /api/tenders/:id/fail — mark a pending UPI/card tender as failed (e.g.
 * customer cancelled the UPI request). Idempotent for an already-failed tender;
 * a confirmed/refunded or non-digital tender is rejected. No cash or ledger
 * movement is written: the sale stays posted and the failed payment is visible
 * on the sale for follow-up.
 */
export function failTender(ctx: ServiceContext, tenderId: string, input: TenderActionRequest = {}): TenderActionResult {
  assertPermission(ctx, 'payment.manage')
  return withImmediate(ctx.db, () => {
    const db = ctx.db
    const storeId = ctx.actor.storeId
    const { tender, sale } = loadTenderForAction(db, storeId, tenderId)
    if (tender.mode === 'cash' || tender.mode === 'credit') {
      throw conflict('TENDER_NOT_FAILABLE', `A ${tender.mode} tender cannot be marked failed`, { tenderId, mode: tender.mode, status: tender.status })
    }
    if (tender.status === 'failed') return tenderActionResult(db, tenderId, sale)
    if (tender.status === 'confirmed') {
      throw conflict('TENDER_ALREADY_CONFIRMED', 'A confirmed tender cannot be marked failed; void the sale instead', { tenderId, status: tender.status })
    }
    if (tender.status !== 'pending') {
      throw conflict('TENDER_NOT_FAILABLE', `A ${tender.status} tender cannot be marked failed`, { tenderId, status: tender.status })
    }
    const now = ctx.now()
    const nowStr = now.toISOString()
    db.prepare("UPDATE tenders SET status = 'failed', provider_status = 'manual_failed' WHERE id = ? AND status = 'pending'").run(tenderId)
    db.prepare("INSERT INTO tender_events(id, tender_id, action, actor_user_id, note, created_at) VALUES (?, ?, 'failed', ?, ?, ?)").run(
      newId(),
      tenderId,
      ctx.actor.userId,
      input.note?.trim() || 'Marked failed at the counter',
      nowStr,
    )
    writeAudit(db, {
      storeId,
      actorUserId: ctx.actor.userId,
      action: 'tender.failed',
      entityType: 'tender',
      entityId: tenderId,
      before: { status: 'pending', reference: tender.reference },
      after: { status: 'failed', reference: tender.reference, saleId: sale.id, invoiceNo: sale.invoice_no, mode: tender.mode, amountPaise: tender.amount_paise },
      metadata: { note: input.note?.trim() || null },
      now,
    })
    syncDigitalPaymentOutboxOnTenderResolution(db, {
      storeId,
      tenderId,
      outcome: 'failed',
      actorUserId: ctx.actor.userId,
      note: input.note?.trim() || 'Marked failed at the counter',
      now,
    })
    return tenderActionResult(db, tenderId, sale)
  })
}

// ─────────────────────────── Tender list (drill-down) ───────────────────────

const TENDER_MODES = ['cash', 'upi', 'card', 'credit'] as const
const TENDER_STATUSES = ['pending', 'confirmed', 'failed', 'refunded'] as const

export interface TenderListQuery {
  /** Comma-separated tender statuses: pending|confirmed|failed|refunded. */
  status?: string
  /** Comma-separated modes: cash|upi|card|credit. */
  mode?: string
  /** Exact sale business date (YYYY-MM-DD). */
  date?: string
  from?: string
  to?: string
  saleId?: string
  /** Partial, case-insensitive invoice-number match. */
  invoiceNo?: string
  /** Exact payment reference. */
  reference?: string
  /** Convenience for RPT-01 pendingDigital: status=pending and mode in (upi,card). */
  pendingDigital?: boolean
  limit?: number
  offset?: number
}

export interface TenderListView {
  items: Array<Record<string, any>>
  total: number
  limit: number
  offset: number
  /** Totals over the whole filtered set (not just the current page). */
  summary: { count: number; amountPaise: number; byMode: Array<{ mode: string; count: number; amountPaise: number }>; byStatus: Array<{ status: string; count: number; amountPaise: number }> }
}

function parseEnumFilter(raw: string | undefined, allowed: readonly string[], field: string): string[] {
  if (!raw) return []
  const values = raw
    .split(',')
    .map((v) => v.trim().toLowerCase())
    .filter(Boolean)
  if (values.length === 0) return []
  const bad = values.filter((v) => !allowed.includes(v))
  if (bad.length > 0) throw badRequest('VALIDATION_ERROR', `${field} must be one of: ${allowed.join(', ')}`, { field, invalid: bad, allowed })
  return [...new Set(values)]
}

/**
 * GET /api/tenders — bounded tender list for reconciliation and drill-down,
 * including RPT-01 `pendingDigital` (call with `?pendingDigital=1&date=YYYY-MM-DD`
 * or `?status=pending&mode=upi,card&date=...`). Joins the immutable sale header
 * for invoice no / business date / sale status / customer name; the raw customer
 * snapshot JSON is not returned. Totals (`summary`) cover the whole filtered
 * set, so the list reconciles with finance's RPT-01 pending-digital count and
 * amount. Default page 50, max 200; newest sale/insertion first.
 *
 * Permissions: any of sale.create, sale.reprint, payment.manage,
 * report.dashboard, audit.read, report.audit (counter, finance and audit roles).
 */
export function listTenders(ctx: ServiceContext, query: TenderListQuery = {}): TenderListView {
  requireAnyPermission(ctx, ['sale.create', 'sale.reprint', 'payment.manage', 'report.dashboard', 'audit.read', 'report.audit'])
  const db = ctx.db
  const where: string[] = ['s.store_id = ?']
  const params: unknown[] = [ctx.actor.storeId]
  const statuses = parseEnumFilter(query.status, TENDER_STATUSES, 'status')
  const modes = parseEnumFilter(query.mode, TENDER_MODES, 'mode')
  if (query.pendingDigital) {
    const pendingStatus = ['pending']
    const digitalModes = ['upi', 'card']
    where.push(`t.status IN (${pendingStatus.map(() => '?').join(',')})`)
    params.push(...pendingStatus)
    where.push(`t.mode IN (${digitalModes.map(() => '?').join(',')})`)
    params.push(...digitalModes)
  }
  if (statuses.length > 0) {
    where.push(`t.status IN (${statuses.map(() => '?').join(',')})`)
    params.push(...statuses)
  }
  if (modes.length > 0) {
    where.push(`t.mode IN (${modes.map(() => '?').join(',')})`)
    params.push(...modes)
  }
  for (const key of ['date', 'from', 'to'] as const) {
    if (query[key] && !isIsoDate(query[key]!)) throw badRequest('VALIDATION_ERROR', `${key} must be a real ISO date (YYYY-MM-DD)`)
  }
  if (query.from && query.to && query.from > query.to) throw badRequest('VALIDATION_ERROR', 'from must not be after to')
  if (query.date) {
    where.push('s.business_date = ?')
    params.push(query.date)
  }
  if (query.from) {
    where.push('s.business_date >= ?')
    params.push(query.from)
  }
  if (query.to) {
    where.push('s.business_date <= ?')
    params.push(query.to)
  }
  if (query.saleId) {
    where.push('t.sale_id = ?')
    params.push(query.saleId)
  }
  if (query.invoiceNo) {
    where.push("s.invoice_no LIKE ? ESCAPE '\\'")
    params.push(`%${query.invoiceNo.replace(/[\\%_]/g, '\\$&')}%`)
  }
  if (query.reference) {
    where.push('t.reference = ?')
    params.push(query.reference)
  }
  const whereSql = where.join(' AND ')
  const fromSql = 'FROM tenders t JOIN sales s ON s.id = t.sale_id'
  const total = (db.prepare(`SELECT COUNT(*) AS c ${fromSql} WHERE ${whereSql}`).get(...(params as never[])) as { c: number }).c
  const { limit, offset } = pagination({ limit: query.limit, offset: query.offset })
  const rows = db
    .prepare(
      `SELECT t.*, s.invoice_no AS invoice_no, s.invoice_number AS invoice_number, s.invoice_series AS invoice_series, s.business_date AS business_date,
              s.status AS sale_status, s.total_paise AS sale_total_paise, s.customer_id AS customer_id, s.customer_snapshot_json AS customer_snapshot_json
       ${fromSql} WHERE ${whereSql}
       ORDER BY s.business_date DESC, t.created_at DESC, t.rowid DESC LIMIT ? OFFSET ?`,
    )
    .all(...(params as never[]), limit, offset) as Array<Record<string, any>>
  const items = rows.map((row) => {
    const snapshot = fromJson<Record<string, unknown>>(row.customer_snapshot_json, {})
    const customerName = typeof snapshot.name === 'string' && snapshot.name.trim() ? snapshot.name : null
    const { customer_snapshot_json, ...rest } = row
    void customer_snapshot_json
    return { ...rest, customerName }
  })
  const byModeRows = db
    .prepare(`SELECT t.mode AS mode, COUNT(*) AS c, COALESCE(SUM(t.amount_paise), 0) AS amount ${fromSql} WHERE ${whereSql} GROUP BY t.mode ORDER BY t.mode`)
    .all(...(params as never[])) as Array<{ mode: string; c: number; amount: number }>
  const byStatusRows = db
    .prepare(`SELECT t.status AS status, COUNT(*) AS c, COALESCE(SUM(t.amount_paise), 0) AS amount ${fromSql} WHERE ${whereSql} GROUP BY t.status ORDER BY t.status`)
    .all(...(params as never[])) as Array<{ status: string; c: number; amount: number }>
  const amountPaise = byModeRows.reduce((sum, r) => sum + Number(r.amount ?? 0), 0)
  return {
    items,
    total,
    limit,
    offset,
    summary: {
      count: total,
      amountPaise,
      byMode: byModeRows.map((r) => ({ mode: r.mode, count: Number(r.c), amountPaise: Number(r.amount) })),
      byStatus: byStatusRows.map((r) => ({ status: r.status, count: Number(r.c), amountPaise: Number(r.amount) })),
    },
  }
}

// ─────────────────────────── Receipts / reprints ────────────────────────────

export interface ReceiptResponse {
  format: ReceiptFormat
  width?: ThermalWidth
  html?: string
  receipt?: ReceiptModel
  /** `null` when the request only rendered receipt JSON (no print attempt logged). */
  printEventId: string | null
  reprintCount: number
}

export interface ReceiptQuery {
  format?: string
  width?: string
}

function resolveReceiptTarget(
  db: Db,
  storeId: string,
  requestedFormat?: string,
  requestedWidth?: string,
): { format: ReceiptFormat; width: ThermalWidth } {
  const store = getStoreRow(db, storeId)
  const storeWidth: ThermalWidth = store.receipt_width === '58mm' ? '58mm' : '80mm'
  let format: ReceiptFormat
  if (requestedFormat === undefined || requestedFormat === '') {
    format = store.receipt_width === 'a4' ? 'a4' : 'thermal'
  } else if (requestedFormat === 'a4' || requestedFormat === 'thermal' || requestedFormat === 'json') {
    format = requestedFormat
  } else {
    throw badRequest('INVALID_RECEIPT_FORMAT', 'Receipt format must be a4, thermal or json')
  }
  let width = storeWidth
  if (requestedWidth !== undefined && requestedWidth !== '') {
    if (requestedWidth !== '58mm' && requestedWidth !== '80mm') throw badRequest('INVALID_RECEIPT_WIDTH', 'Receipt width must be 58mm or 80mm')
    width = requestedWidth
  }
  return { format, width }
}

function renderReceiptResponse(
  ctx: ServiceContext,
  saleId: string,
  format: ReceiptFormat,
  width: ThermalWidth,
  action: 'print' | 'reprint' | null,
  note?: string,
): ReceiptResponse {
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const view = buildSaleView(db, storeId, saleId)
  const prev = (db.prepare("SELECT COUNT(*) AS c FROM print_events WHERE store_id = ? AND sale_id = ? AND kind = 'receipt'").get(storeId, saleId) as { c: number }).c
  const now = ctx.now()
  const model = buildReceiptModel(view, { generatedAt: now.toISOString(), previousPrintCount: prev })
  let printEventId: string | null = null
  if (action) {
    printEventId = newId()
    db.prepare(
      `INSERT INTO print_events(id, store_id, sale_id, kind, format, action, actor_user_id, note, created_at) VALUES (?, ?, ?, 'receipt', ?, ?, ?, ?, ?)`,
    ).run(printEventId, storeId, saleId, format, action, ctx.actor.userId, note ?? null, now.toISOString())
  }
  const out: ReceiptResponse = { format, width, printEventId, reprintCount: prev }
  if (format === 'json') out.receipt = model
  else out.html = renderReceiptHtml(model, format, width)
  return out
}

/**
 * GET /api/sales/:id/receipt — render the receipt. Delivering the printable
 * A4/thermal view logs a `print` attempt (kind receipt); `format=json` is a
 * pure data read of the receipt model and logs nothing.
 */
export function getSaleReceipt(ctx: ServiceContext, saleId: string, query: ReceiptQuery = {}): ReceiptResponse {
  requireAnyPermission(ctx, ['sale.create', 'sale.reprint'])
  return withImmediate(ctx.db, () => {
    const { format, width } = resolveReceiptTarget(ctx.db, ctx.actor.storeId, query.format, query.width)
    return renderReceiptResponse(ctx, saleId, format, width, format === 'json' ? null : 'print')
  })
}

/** POST /api/sales/:id/reprint — log a reprint and return the same invoice. */
export function reprintSale(ctx: ServiceContext, saleId: string, input: ReprintRequest = {}): ReceiptResponse {
  assertPermission(ctx, 'sale.reprint')
  return withImmediate(ctx.db, () => {
    const { format, width } = resolveReceiptTarget(ctx.db, ctx.actor.storeId, input.format, input.width)
    return renderReceiptResponse(ctx, saleId, format, width, 'reprint', input.note)
  })
}

// ───────────────────────────────── Drafts ───────────────────────────────────

export interface SaleDraftView extends Record<string, any> {
  payload: Record<string, unknown>
  customer: Record<string, unknown>
}

function draftView(row: SaleDraftRow): SaleDraftView {
  return {
    ...row,
    payload: fromJson<Record<string, unknown>>(row.payload_json, {}),
    customer: fromJson<Record<string, unknown>>(row.customer_json, {}),
  }
}

function getDraftRow(db: Db, storeId: string, id: string): SaleDraftRow {
  const row = db.prepare('SELECT * FROM sale_drafts WHERE id = ? AND store_id = ?').get(id, storeId) as SaleDraftRow | undefined
  if (!row) throw notFound('Sale draft')
  return row
}

export function listSaleDrafts(
  ctx: ServiceContext,
  query: { status?: string; limit?: number; offset?: number } = {},
): { items: SaleDraftView[]; total: number; limit: number; offset: number } {
  assertPermission(ctx, 'sale.create')
  const where: string[] = ['store_id = ?']
  const params: unknown[] = [ctx.actor.storeId]
  if (query.status) {
    if (!['held', 'posted', 'cancelled'].includes(query.status)) throw badRequest('VALIDATION_ERROR', 'status must be held, posted or cancelled')
    where.push('status = ?')
    params.push(query.status)
  }
  const whereSql = where.join(' AND ')
  const total = (ctx.db.prepare(`SELECT COUNT(*) AS c FROM sale_drafts WHERE ${whereSql}`).get(...(params as never[])) as { c: number }).c
  const { limit, offset } = pagination({ limit: query.limit, offset: query.offset })
  const rows = ctx.db
    .prepare(`SELECT * FROM sale_drafts WHERE ${whereSql} ORDER BY updated_at DESC, created_at DESC, id DESC LIMIT ? OFFSET ?`)
    .all(...(params as never[]), limit, offset) as unknown as SaleDraftRow[]
  return { items: rows.map(draftView), total, limit, offset }
}

export function getSaleDraft(ctx: ServiceContext, id: string): SaleDraftView {
  assertPermission(ctx, 'sale.create')
  return draftView(getDraftRow(ctx.db, ctx.actor.storeId, id))
}

function validateDraftPayload(data: unknown): DraftPayload {
  const result = draftPayloadSchema.safeParse(data)
  if (!result.success) {
    throw badRequest(
      'VALIDATION_ERROR',
      'Draft payload validation failed',
      result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    )
  }
  return result.data
}

/** POST /api/sale-drafts — hold a cart. Never touches stock or reserves lots. */
export function createSaleDraft(ctx: ServiceContext, input: DraftCreateRequest): SaleDraftView {
  assertPermission(ctx, 'sale.create')
  return withImmediate(ctx.db, () => {
    const payload = validateDraftPayload(input.payload)
    const resolved = resolveCustomer(ctx.db, ctx.actor.storeId, input.customerId, input.customer)
    const id = newId()
    const nowStr = ctx.now().toISOString()
    ctx.db
      .prepare(
        `INSERT INTO sale_drafts(id, store_id, label, customer_id, customer_json, payload_json, status, version, created_by, created_at, updated_at, sale_id)
         VALUES (?, ?, ?, ?, ?, ?, 'held', 1, ?, ?, ?, NULL)`,
      )
      .run(id, ctx.actor.storeId, input.label ?? null, resolved.customerId, toJson(resolved.snapshot), toJson(payload), ctx.actor.userId, nowStr, nowStr)
    writeAudit(ctx.db, {
      storeId: ctx.actor.storeId,
      actorUserId: ctx.actor.userId,
      action: 'sale_draft.created',
      entityType: 'sale_draft',
      entityId: id,
      metadata: { label: input.label ?? null, itemCount: payload.items.length },
      now: ctx.now(),
    })
    return draftView(getDraftRow(ctx.db, ctx.actor.storeId, id))
  })
}

/** PATCH /api/sale-drafts/:id — update a held cart; posted/cancelled drafts are immutable. */
export function updateSaleDraft(ctx: ServiceContext, id: string, input: DraftPatchRequest): SaleDraftView {
  assertPermission(ctx, 'sale.create')
  return withImmediate(ctx.db, () => {
    const row = getDraftRow(ctx.db, ctx.actor.storeId, id)
    if (row.status !== 'held') throw conflict('DRAFT_NOT_EDITABLE', `A ${row.status} sale draft cannot be edited`, { draftId: id, status: row.status })
    let label = row.label
    if (input.label !== undefined) label = input.label
    let customerId = row.customer_id
    let customerJson = row.customer_json
    if (input.customerId !== undefined || input.customer !== undefined) {
      const resolved = resolveCustomer(ctx.db, ctx.actor.storeId, input.customerId, input.customer)
      customerId = resolved.customerId
      customerJson = toJson(resolved.snapshot)
    }
    let payloadJson = row.payload_json
    if (input.payload !== undefined) {
      const merged = { ...fromJson<Record<string, unknown>>(row.payload_json, {}), ...input.payload }
      payloadJson = toJson(validateDraftPayload(merged))
    }
    const nowStr = ctx.now().toISOString()
    ctx.db
      .prepare('UPDATE sale_drafts SET label = ?, customer_id = ?, customer_json = ?, payload_json = ?, version = version + 1, updated_at = ? WHERE id = ? AND status = ?')
      .run(label, customerId, customerJson, payloadJson, nowStr, id, 'held')
    writeAudit(ctx.db, {
      storeId: ctx.actor.storeId,
      actorUserId: ctx.actor.userId,
      action: 'sale_draft.updated',
      entityType: 'sale_draft',
      entityId: id,
      now: ctx.now(),
    })
    return draftView(getDraftRow(ctx.db, ctx.actor.storeId, id))
  })
}

/** POST /api/sale-drafts/:id/cancel — cancel a held cart (idempotent for already-cancelled). */
export function cancelSaleDraft(ctx: ServiceContext, id: string): SaleDraftView {
  assertPermission(ctx, 'sale.create')
  return withImmediate(ctx.db, () => {
    const row = getDraftRow(ctx.db, ctx.actor.storeId, id)
    if (row.status === 'posted') throw conflict('DRAFT_ALREADY_POSTED', 'A posted sale draft cannot be cancelled', { draftId: id, saleId: row.sale_id })
    if (row.status === 'held') {
      const nowStr = ctx.now().toISOString()
      ctx.db.prepare("UPDATE sale_drafts SET status = 'cancelled', version = version + 1, updated_at = ? WHERE id = ? AND status = 'held'").run(nowStr, id)
      writeAudit(ctx.db, {
        storeId: ctx.actor.storeId,
        actorUserId: ctx.actor.userId,
        action: 'sale_draft.cancelled',
        entityType: 'sale_draft',
        entityId: id,
        now: ctx.now(),
      })
    }
    return draftView(getDraftRow(ctx.db, ctx.actor.storeId, id))
  })
}

/**
 * POST /api/sale-drafts/:id/post — revalidate and post a held cart through the
 * normal sale path. Idempotent on the post request; replay returns the posted
 * sale body. A different key after the draft was posted is a conflict.
 */
export function postSaleDraft(ctx: ServiceContext, id: string, input: DraftPostRequest): SaleView & { warnings: SaleWarning[] } {
  assertPermission(ctx, 'sale.create')
  const { idempotencyKey, payload } = input
  return withIdempotentOperation(
    ctx.db,
    {
      storeId: ctx.actor.storeId,
      key: idempotencyKey,
      operationType: 'sale_draft.post',
      payload: { draftId: id, payload: payload ?? null },
      now: ctx.now(),
    },
    () => {
      const db = ctx.db
      const storeId = ctx.actor.storeId
      const row = getDraftRow(db, storeId, id)
      if (row.status === 'posted') {
        throw conflict('DRAFT_ALREADY_POSTED', 'This sale draft has already been posted', { draftId: id, saleId: row.sale_id })
      }
      if (row.status === 'cancelled') {
        throw conflict('DRAFT_CANCELLED', 'A cancelled sale draft cannot be posted', { draftId: id })
      }
      const stored = fromJson<Record<string, unknown>>(row.payload_json, {})
      const override = payload ?? {}
      const merged: Record<string, unknown> = { ...stored, ...override }
      const customerJson = fromJson<Record<string, unknown>>(row.customer_json, {})
      if (merged.customerId === undefined && row.customer_id) merged.customerId = row.customer_id
      if (merged.customer === undefined && Object.keys(customerJson).length > 0) merged.customer = customerJson
      merged.idempotencyKey = idempotencyKey
      const saleInput = parseSaleRequestPayload(merged, 'Draft payload is not a valid sale request')
      let result: SaleView & { warnings: SaleWarning[] }
      try {
        result = postSale(ctx, saleInput, { sourceDraftId: id })
      } catch (error) {
        // A held cart never reserves stock: if stock was consumed after the hold,
        // posting is revalidated and surfaces the documented STOCK_CONFLICT code.
        if (error instanceof AppError && (error.code === 'INSUFFICIENT_STOCK' || error.code === 'STOCK_CONFLICT')) {
          throw conflict('STOCK_CONFLICT', 'Stock changed after this cart was held; review the cart and revalidate before posting', error.details)
        }
        throw error
      }
      const nowStr = ctx.now().toISOString()
      db.prepare("UPDATE sale_drafts SET status = 'posted', sale_id = ?, version = version + 1, updated_at = ? WHERE id = ? AND status = 'held'").run(
        result.sale.id as string,
        nowStr,
        id,
      )
      writeAudit(db, {
        storeId,
        actorUserId: ctx.actor.userId,
        action: 'sale_draft.posted',
        entityType: 'sale_draft',
        entityId: id,
        after: { saleId: result.sale.id, invoiceNo: result.sale.invoice_no },
        now: ctx.now(),
      })
      return result
    },
  )
}

// ───────────────────────────────── Returns ──────────────────────────────────

export interface ReturnView {
  return: Record<string, any>
  lines: Array<Record<string, any>>
  sale: Record<string, any> | null
  auditEvents: Array<Record<string, any>>
}

function buildReturnView(db: Db, storeId: string, returnId: string): ReturnView {
  const ret = db.prepare('SELECT * FROM sale_returns WHERE id = ? AND store_id = ?').get(returnId, storeId) as SaleReturnRow | undefined
  if (!ret) throw notFound('Sale return')
  const lines = db.prepare('SELECT * FROM sale_return_lines WHERE return_id = ? ORDER BY rowid').all(returnId) as unknown as SaleReturnLineRow[]
  const lots = db.prepare('SELECT * FROM sale_return_lots WHERE return_id = ? ORDER BY rowid').all(returnId) as unknown as SaleReturnLotRow[]
  const sale = (db
    .prepare('SELECT id, invoice_no, invoice_number, invoice_series, business_date, sold_at, total_paise, status, customer_id FROM sales WHERE id = ?')
    .get(ret.sale_id) as Record<string, any> | undefined) ?? null
  const auditEvents = db
    .prepare("SELECT * FROM audit_events WHERE store_id = ? AND entity_type = 'sale_return' AND entity_id = ? ORDER BY created_at, rowid")
    .all(storeId, returnId) as Array<Record<string, any>>
  // Derived invoice round-off reversal (not stored separately): finance #93's
  // tax reconciliation derives the same value as refund_total_paise -
  // SUM(sale_return_lines.total_reversed_paise). Exposed on the API view so
  // clients can show/reconcile the credit note: line totals + round-off =
  // refund total, and taxable + tax = line total (credit-note value excludes
  // round-off).
  const lineTotalReversed = lines.reduce((sum, l) => sum + Number(l.total_reversed_paise ?? 0), 0)
  const roundoffReversed = Number(ret.refund_total_paise) - lineTotalReversed
  return {
    return: { ...ret, roundoff_reversed_paise: roundoffReversed },
    lines: lines.map((l) => ({ ...l, lots: lots.filter((x) => x.return_line_id === l.id) })),
    sale,
    auditEvents,
  }
}

export interface ReturnListQuery {
  saleId?: string
  from?: string
  to?: string
  refundMode?: string
  limit?: number
  offset?: number
}

/** GET /api/returns — paginated return history (filters: saleId, from, to, refundMode). */
export function listSaleReturns(
  ctx: ServiceContext,
  q: ReturnListQuery = {},
): { items: Array<Record<string, any>>; total: number; limit: number; offset: number } {
  requireAnyPermission(ctx, ['return.create', 'audit.read', 'report.audit'])
  const where: string[] = ['r.store_id = ?']
  const params: unknown[] = [ctx.actor.storeId]
  if (q.saleId) {
    where.push('r.sale_id = ?')
    params.push(q.saleId)
  }
  for (const key of ['from', 'to'] as const) {
    if (q[key] && !isIsoDate(q[key]!)) throw badRequest('VALIDATION_ERROR', `${key} must be a real ISO date (YYYY-MM-DD)`)
  }
  if (q.from) {
    where.push('r.business_date >= ?')
    params.push(q.from)
  }
  if (q.to) {
    where.push('r.business_date <= ?')
    params.push(q.to)
  }
  if (q.refundMode) {
    if (!['cash', 'credit'].includes(q.refundMode)) throw badRequest('VALIDATION_ERROR', 'refundMode must be cash or credit')
    where.push('r.refund_mode = ?')
    params.push(q.refundMode)
  }
  const whereSql = where.join(' AND ')
  const total = (ctx.db.prepare(`SELECT COUNT(*) AS c FROM sale_returns r WHERE ${whereSql}`).get(...(params as never[])) as { c: number }).c
  const { limit, offset } = pagination({ limit: q.limit, offset: q.offset })
  const rows = ctx.db
    .prepare(
      `SELECT r.*, s.invoice_no AS invoice_no, s.status AS sale_status, s.customer_id AS customer_id
       FROM sale_returns r JOIN sales s ON s.id = r.sale_id
       WHERE ${whereSql} ORDER BY r.created_at DESC, r.rowid DESC LIMIT ? OFFSET ?`,
    )
    .all(...(params as never[]), limit, offset) as Array<Record<string, any>>
  return { items: rows, total, limit, offset }
}

/** GET /api/returns/:id — return detail with lines, quarantined lots and audit trail. */
export function getSaleReturn(ctx: ServiceContext, returnId: string): ReturnView {
  requireAnyPermission(ctx, ['return.create', 'audit.read', 'report.audit'])
  return buildReturnView(ctx.db, ctx.actor.storeId, returnId)
}

export interface ReturnPlanLine {
  item: { saleLineId: string; qtyBase: number; kind?: 'paid' | 'free' }
  line: SaleLineRow
  /** STK-01: paid returns refund the paid value; free returns refund nothing (COGS/stock only). */
  returnKind: 'paid' | 'free'
  returnLineId: string
  reversal: ReturnReversalShape
  qtyUnits: number
  lotAllocs: Array<{ saleLineLot: SaleLineLotRow; qtyBase: number; cogsReversedPaise: number }>
  cogsReversedPaise: number
}

interface ReturnReversalShape {
  grossPaise: number
  discountPaise: number
  taxablePaise: number
  cgstPaise: number
  sgstPaise: number
  igstPaise: number
  totalPaise: number
  cogsPaise: number
}

/**
 * POST /api/sales/:id/returns — idempotent, invoice-linked full/partial return.
 * Returned stock always moves into `quarantined`; refunds are cash (negative
 * cash movement attached to an open shift; 409 NO_OPEN_SHIFT when none) or
 * credit (negative customer ledger entry, no shift required).
 */
export function createSaleReturn(ctx: ServiceContext, saleId: string, input: SaleReturnRequest): ReturnView {
  assertPermission(ctx, 'return.create')
  const { idempotencyKey, ...rest } = input
  return withIdempotentOperation(
    ctx.db,
    { storeId: ctx.actor.storeId, key: idempotencyKey, operationType: 'sale.return', payload: { saleId, ...rest }, now: ctx.now() },
    () => postSaleReturn(ctx, saleId, input),
  )
}

function postSaleReturn(ctx: ServiceContext, saleId: string, input: SaleReturnRequest): ReturnView {
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const now = ctx.now()
  const nowStr = now.toISOString()
  const bizDate = businessDate(ctx)
  const sale = db.prepare('SELECT * FROM sales WHERE id = ? AND store_id = ?').get(saleId, storeId) as SaleRow | undefined
  if (!sale) throw notFound('Sale')
  if (sale.status === 'voided') throw conflict('SALE_VOIDED', 'A voided sale cannot be returned', { saleId })
  if (!input.reason || !input.reason.trim()) throw badRequest('VALIDATION_ERROR', 'A return reason is required')
  if (!input.items || input.items.length === 0) throw badRequest('EMPTY_RETURN', 'At least one sale line is required for a return')
  // STK-01: a free-unit-only wholesale return refunds ₹0 (no cash movement, no ledger entry, no
  // COGS credit note). It therefore needs neither an open cash shift nor a customer on the sale;
  // the shift/customer requirements apply only when the return actually refunds money (paid or
  // mixed paid+free returns). Free return still needs the normal return.create permission.
  const allFreeReturn = sale.sale_mode === 'wholesale' && input.items.every((item) => item.kind === 'free')
  if (input.refundMode === 'credit' && !sale.customer_id && !allFreeReturn) {
    throw conflict('CUSTOMER_REQUIRED', 'A credit refund requires a customer on the original sale', { saleId })
  }
  // Cash refunds must land in an open shift (finance computes expected drawer
  // cash strictly from `cash_movements.shift_id`); reject before writing any
  // return/stock/quarantine rows. Credit refunds (negative customer ledger
  // entry) need no shift. A ₹0 free-only return writes no cash movement.
  const requiresCashShift = input.refundMode === 'cash' && !allFreeReturn
  const openShift = requiresCashShift ? findOpenShift(db, storeId, ctx.actor.userId) : undefined
  if (requiresCashShift && !openShift) {
    throw conflict('NO_OPEN_SHIFT', 'Open a cash shift before processing a cash refund', { saleId, refundMode: 'cash' })
  }
  const seen = new Set<string>()
  for (const item of input.items) {
    if (seen.has(item.saleLineId)) throw badRequest('DUPLICATE_RETURN_LINE', 'A sale line can appear only once per return', { saleLineId: item.saleLineId })
    seen.add(item.saleLineId)
    if (!Number.isInteger(item.qtyBase) || item.qtyBase <= 0) throw badRequest('INVALID_QUANTITY', 'Return quantity must be a positive whole number of base units')
  }
  const saleLines = db.prepare('SELECT * FROM sale_lines WHERE sale_id = ? ORDER BY line_no, id').all(saleId) as unknown as SaleLineRow[]
  const lineById = new Map(saleLines.map((l) => [l.id, l]))
  for (const item of input.items) {
    if (!lineById.has(item.saleLineId)) {
      throw badRequest('SALE_LINE_NOT_IN_SALE', 'The sale line does not belong to this invoice', { saleLineId: item.saleLineId, saleId })
    }
  }
  // STK-01: cumulative returns are tracked per kind (paid vs free) so each cap is independent.
  // Historical/retail rows default to 'paid'.
  const priorByKind = new Map<string, number>()
  for (const r of db
    .prepare(
      `SELECT sl.sale_line_id AS id, COALESCE(sl.return_kind, 'paid') AS kind, COALESCE(SUM(sl.qty_base), 0) AS qty FROM sale_return_lines sl
       JOIN sale_returns sr ON sr.id = sl.return_id WHERE sr.sale_id = ? GROUP BY sl.sale_line_id, COALESCE(sl.return_kind, 'paid')`,
    )
    .all(saleId) as Array<{ id: string; kind: string; qty: number }>) {
    priorByKind.set(`${r.id}:${r.kind}`, Number(r.qty ?? 0))
  }
  const saleIsWholesale = sale.sale_mode === 'wholesale'
  const priorByLot = new Map<string, number>()
  for (const r of db
    .prepare(
      `SELECT srl.sale_line_lot_id AS id, COALESCE(SUM(srl.qty_base), 0) AS qty FROM sale_return_lots srl
       JOIN sale_returns sr ON sr.id = srl.return_id WHERE sr.sale_id = ? GROUP BY srl.sale_line_lot_id`,
    )
    .all(saleId) as Array<{ id: string; qty: number }>) {
    priorByLot.set(r.id, Number(r.qty ?? 0))
  }
  const priorTotalRow = db.prepare('SELECT COALESCE(SUM(total_reversed_paise), 0) AS total FROM sale_return_lines WHERE sale_id = ?').get(saleId) as { total: number }
  const priorReturnedLineTotal = Number(priorTotalRow.total ?? 0)
  const returnCount = (db.prepare('SELECT COUNT(*) AS c FROM sale_returns WHERE sale_id = ?').get(saleId) as { c: number }).c
  const returnId = newId()
  const returnNo = `RET-${sale.invoice_no}-${String(returnCount + 1).padStart(2, '0')}`

  const plans: ReturnPlanLine[] = []
  for (const item of input.items) {
    const line = lineById.get(item.saleLineId)!
    const returnKind: 'paid' | 'free' = saleIsWholesale ? (item.kind ?? 'paid') : 'paid'
    if (!saleIsWholesale && item.kind === 'free') {
      throw badRequest('RETURN_KIND_NOT_APPLICABLE', 'Free-unit returns apply only to wholesale invoices', { saleLineId: line.id })
    }
    const paidBase = saleIsWholesale ? (line.paid_qty_base ?? line.qty_base) : line.qty_base
    const freeBase = saleIsWholesale ? (line.free_qty_base ?? 0) : 0
    const kindBase = returnKind === 'free' ? freeBase : paidBase
    const alreadyReturned = priorByKind.get(`${line.id}:${returnKind}`) ?? 0
    const remaining = kindBase - alreadyReturned
    if (item.qtyBase > remaining) {
      throw conflict('RETURN_QTY_EXCEEDED', `Only ${Math.max(0, remaining)} base units of this line (${returnKind}) can still be returned`, {
        saleLineId: line.id,
        kind: returnKind,
        soldQtyBase: line.qty_base,
        soldPaidQtyBase: paidBase,
        soldFreeQtyBase: freeBase,
        alreadyReturnedQtyBase: alreadyReturned,
        requestedQtyBase: item.qtyBase,
        remainingQtyBase: Math.max(0, remaining),
      })
    }
    // Paid return: exact proportional reversal of the paid value/tax (same arithmetic as retail).
    // Free return: nothing was charged, so refund/taxable/tax/total are 0; only the original
    // lot-linked COGS is reversed and stock is quarantined (never a refund for a free unit).
    const reversal: ReturnReversalShape =
      returnKind === 'free'
        ? { grossPaise: 0, discountPaise: 0, taxablePaise: 0, cgstPaise: 0, sgstPaise: 0, igstPaise: 0, totalPaise: 0, cogsPaise: 0 }
        : computeReturnReversal({
            soldQtyBase: paidBase,
            alreadyReturnedQtyBase: alreadyReturned,
            returnQtyBase: item.qtyBase,
            amounts: {
              grossPaise: line.gross_paise,
              discountPaise: line.discount_paise,
              taxablePaise: line.taxable_paise,
              cgstPaise: line.cgst_paise,
              sgstPaise: line.sgst_paise,
              igstPaise: line.igst_paise,
              totalPaise: line.line_total_paise,
              cogsPaise: line.cogs_paise,
            },
            taxInclusive: Boolean(line.tax_inclusive),
          })
    const saleLineLots = db.prepare('SELECT * FROM sale_line_lots WHERE sale_line_id = ? ORDER BY rowid').all(line.id) as unknown as SaleLineLotRow[]
    let remainingQty = item.qtyBase
    const lotAllocs: ReturnPlanLine['lotAllocs'] = []
    for (const lot of saleLineLots) {
      if (remainingQty <= 0) break
      const alreadyLot = priorByLot.get(lot.id) ?? 0
      const available = lot.qty_base - alreadyLot
      if (available <= 0) continue
      const take = Math.min(available, remainingQty)
      if (take <= 0) continue
      const cogsRev = computeLotCogsReversal(lot.cogs_paise, lot.qty_base, alreadyLot, take)
      lotAllocs.push({ saleLineLot: lot, qtyBase: take, cogsReversedPaise: cogsRev })
      remainingQty -= take
    }
    if (remainingQty > 0) throw new Error('Internal error: original lot allocations do not cover the return quantity')
    const factorRow = db.prepare('SELECT factor_to_base FROM product_units WHERE product_id = ? AND code = ?').get(line.product_id, line.unit_code) as
      | { factor_to_base: number }
      | undefined
    const factor = factorRow?.factor_to_base && factorRow.factor_to_base > 0 ? factorRow.factor_to_base : 1
    plans.push({
      item: { ...item, kind: returnKind },
      line,
      returnKind,
      returnLineId: newId(),
      reversal,
      qtyUnits: Math.max(1, Math.ceil(item.qtyBase / factor)),
      lotAllocs,
      cogsReversedPaise: lotAllocs.reduce((s, a) => s + a.cogsReversedPaise, 0),
    })
  }

  const sumPlans = (pick: (p: ReturnPlanLine) => number) => plans.reduce((s, p) => s + pick(p), 0)
  const returnLineTotal = sumPlans((p) => p.reversal.totalPaise)
  const roundoffReversal = computeRoundoffReversal(sale.roundoff_paise, sale.total_paise - sale.roundoff_paise, priorReturnedLineTotal, returnLineTotal)
  const refundTotal = returnLineTotal + roundoffReversal
  const taxableReversed = sumPlans((p) => p.reversal.taxablePaise)
  const taxReversed = sumPlans((p) => p.reversal.cgstPaise + p.reversal.sgstPaise + p.reversal.igstPaise)
  const cogsReversed = sumPlans((p) => p.cogsReversedPaise)

  // Round-off reversal is not a per-line tax bucket: it is folded into
  // refund_total_paise, so refund_total = SUM(sale_return_lines.total_reversed)
  // + roundoff. Finance tax reconciliation (#93) derives
  // roundoff_reversed = refund_total_paise - SUM(line total_reversed); a full
  // return of a 299 +1 round-off sale therefore refunds 300 with line totals 299
  // and a derived round-off of 1. The credit-note/tax value (taxable + tax) is
  // the line total only; round-off is reported separately by that derivation.
  db.prepare(
    `INSERT INTO sale_returns(id, store_id, return_no, sale_id, business_date, reason, notes, refund_mode, refund_total_paise, taxable_reversed_paise,
       tax_reversed_paise, cogs_reversed_paise, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    returnId,
    storeId,
    returnNo,
    saleId,
    bizDate,
    input.reason.trim(),
    input.notes ?? null,
    input.refundMode,
    refundTotal,
    taxableReversed,
    taxReversed,
    cogsReversed,
    ctx.actor.userId,
    nowStr,
  )

  const returnGroupId = newId()
  for (const plan of plans) {
    const line = plan.line
    const rev = plan.reversal
    db.prepare(
      `INSERT INTO sale_return_lines(id, return_id, sale_line_id, sale_id, product_id, unit_code, qty_units, qty_base, unit_price_paise,
         gross_reversed_paise, discount_reversed_paise, taxable_reversed_paise, cgst_reversed_paise, sgst_reversed_paise, igst_reversed_paise,
         total_reversed_paise, cogs_reversed_paise, tax_rate_bp, return_kind, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      plan.returnLineId,
      returnId,
      line.id,
      saleId,
      line.product_id,
      line.unit_code,
      plan.qtyUnits,
      plan.item.qtyBase,
      line.unit_price_paise,
      rev.grossPaise,
      rev.discountPaise,
      rev.taxablePaise,
      rev.cgstPaise,
      rev.sgstPaise,
      rev.igstPaise,
      rev.totalPaise,
      plan.cogsReversedPaise,
      line.tax_rate_bp,
      plan.returnKind,
      nowStr,
    )
    for (const alloc of plan.lotAllocs) {
      db.prepare(
        `INSERT INTO sale_return_lots(id, return_line_id, return_id, sale_id, sale_line_lot_id, lot_id, product_id, qty_base, cogs_reversed_paise,
           disposition, disposition_by, disposition_at, disposition_reason, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'quarantined', NULL, NULL, NULL, ?)`,
      ).run(
        newId(),
        plan.returnLineId,
        returnId,
        saleId,
        alloc.saleLineLot.id,
        alloc.saleLineLot.lot_id,
        alloc.saleLineLot.product_id,
        alloc.qtyBase,
        alloc.cogsReversedPaise,
        nowStr,
      )
      appendStockMovement(db, {
        storeId,
        lotId: alloc.saleLineLot.lot_id,
        productId: alloc.saleLineLot.product_id,
        movementGroupId: returnGroupId,
        type: 'sale_return',
        state: 'quarantined',
        qtyDelta: alloc.qtyBase,
        sourceType: 'sale_return',
        sourceId: returnId,
        reason: `Return ${returnNo}: ${input.reason.trim()}`,
        actorUserId: ctx.actor.userId,
        businessDate: bizDate,
        now,
      })
    }
  }

  // STK-01: a free-unit-only return refunds nothing (refundTotal = 0) — do not write a zero cash
  // movement or a zero credit-note ledger entry. Stock quarantine and COGS reversal still happen.
  if (input.refundMode === 'cash') {
    if (refundTotal > 0) {
      // Same accounting date as the return journal: max(sale business date, return business date), so a
      // (backdated) return can never be dated before the sale. FIN-06 B1/B3.
      const refundAccountingDate = bizDate >= sale.business_date ? bizDate : sale.business_date
      db.prepare(
        `INSERT INTO cash_movements(id, store_id, shift_id, type, amount_paise, reference_type, reference_id, note, created_by, created_at, business_date)
         VALUES (?, ?, ?, 'sale_refund', ?, 'sale_return', ?, ?, ?, ?, ?)`,
      ).run(newId(), storeId, openShift!.id, -refundTotal, returnId, `Cash refund ${returnNo} against ${sale.invoice_no}`, ctx.actor.userId, nowStr, refundAccountingDate)
    }
  } else if (refundTotal > 0) {
    db.prepare(
      `INSERT INTO ledger_entries(id, store_id, party_type, party_id, entry_type, doc_type, doc_id, doc_no, doc_date, amount_paise, description, created_by, created_at)
       VALUES (?, ?, 'customer', ?, 'sale_return', 'sale_return', ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      newId(),
      storeId,
      sale.customer_id!,
      returnId,
      returnNo,
      bizDate,
      -refundTotal,
      `Sales return ${returnNo} against ${sale.invoice_no}`,
      ctx.actor.userId,
      nowStr,
    )
  }

  writeAudit(db, {
    storeId,
    actorUserId: ctx.actor.userId,
    action: 'sale.returned',
    entityType: 'sale_return',
    entityId: returnId,
    reason: input.reason.trim(),
    after: {
      saleId,
      invoiceNo: sale.invoice_no,
      returnNo,
      refundMode: input.refundMode,
      refundTotalPaise: refundTotal,
      taxableReversedPaise: taxableReversed,
      taxReversedPaise: taxReversed,
      cogsReversedPaise: cogsReversed,
      lines: plans.map((p) => ({ saleLineId: p.line.id, kind: p.returnKind, qtyBase: p.item.qtyBase, totalReversedPaise: p.reversal.totalPaise, cogsReversedPaise: p.cogsReversedPaise })),
      paidRefundTotalPaise: plans.filter((p) => p.returnKind === 'paid').reduce((sum, p) => sum + p.reversal.totalPaise, 0),
      freeQtyBase: plans.filter((p) => p.returnKind === 'free').reduce((sum, p) => sum + p.item.qtyBase, 0),
    },
    metadata: { quarantineOnly: true, roundoffReversedPaise: roundoffReversal, refundTotalReconciles: refundTotal === returnLineTotal + roundoffReversal },
    now,
  })
  return buildReturnView(db, storeId, returnId)
}

/**
 * POST /api/sales/:id/returns/:returnId/dispositions
 * POST /api/returns/:id/dispositions  (also /disposition alias)
 * Pharmacist/owner `return.disposition`; only a quarantined return lot can be
 * disposed. `saleable` moves quarantined → saleable; `disposed` moves
 * quarantined → disposed; `supplier_return` keeps the stock quarantined and
 * records the decision. Financial records are untouched.
 */
export function disposeReturnLot(
  ctx: ServiceContext,
  returnId: string,
  input: ReturnDispositionRequest,
  options: { saleId?: string } = {},
): ReturnView {
  assertPermission(ctx, 'return.disposition')
  return withImmediate(ctx.db, () => {
    const db = ctx.db
    const storeId = ctx.actor.storeId
    const now = ctx.now()
    const ret = db.prepare('SELECT * FROM sale_returns WHERE id = ? AND store_id = ?').get(returnId, storeId) as SaleReturnRow | undefined
    if (!ret) throw notFound('Sale return')
    if (options.saleId && ret.sale_id !== options.saleId) {
      throw notFound('Sale return for this sale')
    }
    const lot = db.prepare('SELECT * FROM sale_return_lots WHERE id = ? AND return_id = ?').get(input.returnLotId, returnId) as SaleReturnLotRow | undefined
    if (!lot) throw notFound('Return lot')
    if (!input.reason || !input.reason.trim()) throw badRequest('VALIDATION_ERROR', 'A disposition reason is required')
    if (lot.disposition !== 'quarantined') {
      throw conflict('ALREADY_DISPOSED', `This returned lot has already been marked "${lot.disposition}"`, {
        returnLotId: lot.id,
        disposition: lot.disposition,
        dispositionBy: lot.disposition_by,
        dispositionAt: lot.disposition_at,
      })
    }
    const bizDate = businessDate(ctx)
    // INV-08 pooled quarantine: `saleable`/`disposed` move stock out of the shared quarantined
    // bucket. Only FREE quarantine may be consumed. Pending-excursion qty and supplier-return
    // disposition qty are held for the review / supplier-return flow; supplier-return draft
    // holds are also protected. (A `supplier_return` marker moves no stock and stays allowed.)
    const hold = getQuarantineHoldSummary(db, storeId, lot.lot_id)
    if (input.decision !== 'supplier_return') {
      if (hold.hasPendingExcursion || hold.hasSupplierReturnDispositionHold) {
        throw conflict('QUARANTINE_HELD_BY_EXCURSION', 'This returned stock is in a quarantine bucket that also holds stock reserved for an open cold-storage excursion or supplier-return disposition; it cannot be released or disposed until the review/supplier-return flow consumes its hold', holdDetails(hold))
      }
      if (hold.hasAnyHold && lot.qty_base > hold.freeQtyBase) {
        throw conflict('QUARANTINE_HELD_BY_EXCURSION', `Only ${hold.freeQtyBase} free quarantined base unit(s) can be dispositioned; the rest is held by supplier-return/excursion holds`, holdDetails(hold))
      }
    }
    const moveInput = {
      storeId,
      lotId: lot.lot_id,
      productId: lot.product_id,
      type: 'return_disposition',
      qtyBase: lot.qty_base,
      sourceType: 'sale_return',
      sourceId: returnId,
      reason: `Return disposition (${input.decision}): ${input.reason.trim()}`,
      actorUserId: ctx.actor.userId,
      businessDate: bizDate,
      now,
    }
    if (input.decision === 'saleable') {
      moveStockState(db, { ...moveInput, from: 'quarantined', to: 'saleable' })
    } else if (input.decision === 'disposed') {
      moveStockState(db, { ...moveInput, from: 'quarantined', to: 'disposed' })
    }
    // supplier_return: stock stays quarantined; only the disposition marker changes.
    db.prepare('UPDATE sale_return_lots SET disposition = ?, disposition_by = ?, disposition_at = ?, disposition_reason = ? WHERE id = ?').run(
      input.decision,
      ctx.actor.userId,
      now.toISOString(),
      input.reason.trim(),
      lot.id,
    )
    writeAudit(db, {
      storeId,
      actorUserId: ctx.actor.userId,
      action: 'return.disposition',
      entityType: 'sale_return',
      entityId: returnId,
      reason: input.reason.trim(),
      before: { returnLotId: lot.id, disposition: 'quarantined' },
      after: {
        returnLotId: lot.id,
        disposition: input.decision,
        lotId: lot.lot_id,
        productId: lot.product_id,
        qtyBase: lot.qty_base,
        holdsAtDisposition: holdDetails(hold),
      },
      metadata: { returnLotId: lot.id, decision: input.decision, financialUnchanged: true },
      now,
    })
    return buildReturnView(db, storeId, returnId)
  })
}
