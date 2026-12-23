/**
 * POS-11 — institutional quotations (special negotiated billing).
 *
 * A quotation is a frozen, effective-dated institutional price offer for a saved
 * customer: a set of lines with catalogue product/unit/qty, optional negotiated
 * unit price (never above the lot MRP) and optional line discount, priced by
 * the same `priceBill` engine as a sale (GST, inclusive/exclusive tax, whole-
 * rupee round-off). It has a validity window and an auditable lifecycle:
 *
 *   open -> accepted -> converted (into a normal posted sale)
 *   open|accepted -> cancelled
 *   open|accepted past valid_until = expired (computed; accept/convert refuse)
 *
 * Rules:
 * - Creation requires a saved, active customer and quotation.manage (+sale.create
 *   because pricing uses the shared sale quote). No offers are auto-applied to a
 *   quotation (its negotiated price/discount is the agreed pricing); its total is
 *   exactly what will be quoted to the customer.
 * - Lines are locked after creation (`PATCH` edits validity window/notes/terms/
 *   prescription link only, and only while open); a changed line set needs a new
 *   quotation.
 * - Accepting records that the customer accepted the quotation; it is allowed
 *   only within the validity window. Accepting twice is idempotent.
 * - Converting (POST /quotations/:id/convert) posts a NORMAL sale through
 *   `createSale` inside one transaction, with the quotation's tenders, customer
 *   and accepted price/discount. Before posting it REVALIDATES:
 *     * status accepted + business date within [validFrom, validUntil];
 *     * current pricing via `quoteSale` (recomputed from live lot MRP/FEFO and
 *       current tax rules): every line's effective unit price, line total and
 *       the bill total must equal the quotation snapshot, otherwise
 *       `409 QUOTATION_PRICE_CHANGED` (with the changed lines/fields);
 *     * current lot availability (stock errors propagate, e.g. 409
 *       INSUFFICIENT_STOCK); reservations/expiry sweep runs as normal;
 *     * the normal Rx gate: a restricted quotation line needs a verified
 *       prescription (quotation prescription link or the conversion's
 *       prescriptionId) — `RX_*` is surfaced and nothing is posted.
 *   Any failure leaves the quotation accepted (never converted), writes no
 *   sale and no stock/ledger movement. A successful conversion links
 *   `sales.quotation_id`, marks the quotation converted and locks it.
 * - Quotation rows/lines are never deleted (DB triggers); cancel instead.
 */
import { z } from 'zod'
import type { Db } from '../db'
import { newId, toJson, fromJson, withImmediate, withIdempotentOperation, pagination } from '../db'
import type { ServiceContext } from '../context'
import { assertPermission, businessDate } from '../context'
import { writeAudit } from '../audit'
import { AppError, badRequest, conflict, notFound } from '../../shared/errors'
import { isIsoDate } from '../../shared/dates'
import { getCustomerRow } from './customers'
import { getProduct, getProductUnits, getRuleForDate } from './inventory-core'
import { quoteSale, createSale, getSale, type QuoteView, type SaleRequest, type SaleView } from './sales'

const QUOTATION_STATUSES = ['open', 'accepted', 'converted', 'cancelled'] as const
type QuotationStatus = (typeof QUOTATION_STATUSES)[number]

interface QuotationRow {
  id: string
  store_id: string
  quote_no: string
  customer_id: string
  customer_snapshot_json: string
  status: QuotationStatus
  valid_from: string
  valid_until: string
  notes: string | null
  terms: string | null
  prescription_id: string | null
  pricing_snapshot_json: string
  quoted_total_paise: number
  quoted_taxable_paise: number
  created_by: string
  created_at: string
  updated_at: string
  accepted_at: string | null
  accepted_by: string | null
  acceptance_note: string | null
  converted_at: string | null
  converted_by: string | null
  converted_sale_id: string | null
  cancelled_at: string | null
  cancelled_by: string | null
  cancel_reason: string | null
}

interface QuotationLineRow {
  id: string
  quotation_id: string
  store_id: string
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
  notes: string | null
  created_at: string
}

interface QuotationTotalsSnapshot {
  grossPaise: number
  discountPaise: number
  taxablePaise: number
  cgstPaise: number
  sgstPaise: number
  igstPaise: number
  taxPaise: number
  roundoffPaise: number
  totalPaise: number
  cogsPaise: number
  lineTotalPaise: number
}

interface QuotationPricingSnapshot {
  roundOff: boolean
  totals: QuotationTotalsSnapshot
  lines: Array<{
    productId: string
    unitCode: string
    qtyUnits: number
    unitMrpPaise: number
    unitPricePaise: number
    grossPaise: number
    discountPaise: number
    taxablePaise: number
    lineTotalPaise: number
    priceOverridden: boolean
  }>
}

// ───────────────────────────── Input schemas ────────────────────────────────

const isoDate = z.string().trim().refine((v) => isIsoDate(v), 'Must be a real ISO date (YYYY-MM-DD)')

export const quotationLineInputSchema = z.object({
  productId: z.string().trim().min(1),
  unitCode: z.string().trim().min(1).max(40),
  qtyUnits: z.number().int().positive(),
  unitPricePaise: z.number().int().positive().optional(),
  discountPaise: z.number().int().nonnegative().optional(),
  notes: z.string().trim().max(300).optional().nullable(),
})
export type QuotationLineInput = z.infer<typeof quotationLineInputSchema>

export const quotationCreateSchema = z.object({
  idempotencyKey: z.string().trim().min(1).max(160).optional(),
  customerId: z.string().trim().min(1),
  validFrom: isoDate.optional(),
  validUntil: isoDate,
  notes: z.string().trim().max(1000).optional().nullable(),
  terms: z.string().trim().max(1000).optional().nullable(),
  prescriptionId: z.string().trim().min(1).optional().nullable(),
  roundOff: z.boolean().optional(),
  items: z.array(quotationLineInputSchema).min(1).max(100),
})
export type QuotationCreateRequest = z.infer<typeof quotationCreateSchema>

export const quotationUpdateSchema = z.object({
  validFrom: isoDate.optional(),
  validUntil: isoDate.optional(),
  notes: z.string().trim().max(1000).optional().nullable(),
  terms: z.string().trim().max(1000).optional().nullable(),
  prescriptionId: z.string().trim().min(1).optional().nullable(),
})
export type QuotationUpdateRequest = z.infer<typeof quotationUpdateSchema>

export const quotationAcceptSchema = z.object({
  note: z.string().trim().max(500).optional().nullable(),
})
export type QuotationAcceptRequest = z.infer<typeof quotationAcceptSchema>

export const quotationCancelSchema = z.object({
  reason: z.string().trim().max(500).optional().nullable(),
})
export type QuotationCancelRequest = z.infer<typeof quotationCancelSchema>

export const quotationConvertSchema = z.object({
  idempotencyKey: z.string().trim().min(1).max(160),
  tenders: z
    .array(
      z.object({
        mode: z.enum(['cash', 'upi', 'card', 'credit']),
        amountPaise: z.number().int().positive(),
        tenderedPaise: z.number().int().nonnegative().optional(),
        reference: z.string().trim().max(120).optional().nullable(),
        status: z.enum(['pending', 'confirmed']).optional(),
      }),
    )
    .min(1)
    .max(20),
  shiftId: z.string().trim().min(1).optional(),
  prescriptionId: z.string().trim().min(1).optional(),
  notes: z.string().trim().max(1000).optional().nullable(),
})
export type QuotationConvertRequest = z.infer<typeof quotationConvertSchema>

// ─────────────────────────────── Row helpers ────────────────────────────────

function getQuotationRow(db: Db, storeId: string, id: string): QuotationRow {
  const row = db.prepare('SELECT * FROM quotations WHERE id = ? AND store_id = ?').get(id, storeId) as QuotationRow | undefined
  if (!row) throw notFound('Quotation')
  return row
}

function getQuotationLines(db: Db, quotationId: string): QuotationLineRow[] {
  return db.prepare('SELECT * FROM quotation_lines WHERE quotation_id = ? ORDER BY line_no ASC, rowid ASC').all(quotationId) as unknown as QuotationLineRow[]
}

export interface QuotationLineView {
  id: string
  lineNo: number
  productId: string
  productName: string
  skuCode: string
  strength: string | null
  unitCode: string
  qtyUnits: number
  qtyBase: number
  unitMrpPaise: number
  unitPricePaise: number
  priceOverridden: boolean
  grossPaise: number
  discountPaise: number
  taxablePaise: number
  taxRateBp: number
  taxInclusive: boolean
  cgstPaise: number
  sgstPaise: number
  igstPaise: number
  lineTotalPaise: number
  schedule: string | null
  requiresPrescription: boolean
  notes: string | null
}

export interface QuotationView {
  id: string
  quoteNo: string
  status: QuotationStatus
  /** Computed: open/accepted past valid_until shows as expired. */
  state: 'open' | 'accepted' | 'converted' | 'cancelled' | 'expired'
  expired: boolean
  customerId: string
  customer: { id: string; name: string; type: string | null; customerCategory: string | null; phone: string | null; gstin: string | null; stateCode: string | null; address: string | null }
  validFrom: string
  validUntil: string
  notes: string | null
  terms: string | null
  prescriptionId: string | null
  lines: QuotationLineView[]
  totals: QuotationTotalsSnapshot
  roundOff: boolean
  rxRequired: boolean
  quotedTotalPaise: number
  quotedTaxablePaise: number
  createdBy: string
  createdAt: string
  updatedAt: string
  acceptedAt: string | null
  acceptedBy: string | null
  acceptanceNote: string | null
  convertedAt: string | null
  convertedBy: string | null
  convertedSaleId: string | null
  convertedSale: { id: string; invoiceNo: string; totalPaise: number; status: string } | null
  cancelledAt: string | null
  cancelledBy: string | null
  cancelReason: string | null
  canAccept: boolean
  canConvert: boolean
  canCancel: boolean
}

function quotationState(row: QuotationRow, bizDate: string): QuotationView['state'] {
  if (row.status === 'cancelled' || row.status === 'converted') return row.status
  if (bizDate > row.valid_until) return 'expired'
  return row.status
}

function buildQuotationView(ctx: Pick<ServiceContext, 'db' | 'actor'>, row: QuotationRow): QuotationView {
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const bizDate = businessDate(ctx as ServiceContext)
  const lines = getQuotationLines(db, row.id)
  const state = quotationState(row, bizDate)
  const snapshot = fromJson<QuotationPricingSnapshot>(row.pricing_snapshot_json, { roundOff: false, totals: {} as QuotationTotalsSnapshot, lines: [] })
  const customer = fromJson<QuotationView['customer']>(row.customer_snapshot_json, { id: row.customer_id, name: '', type: null, customerCategory: null, phone: null, gstin: null, stateCode: null, address: null })
  const sale = row.converted_sale_id
    ? (db.prepare('SELECT id, invoice_no, total_paise, status FROM sales WHERE id = ? AND store_id = ?').get(row.converted_sale_id, storeId) as { id: string; invoice_no: string; total_paise: number; status: string } | undefined)
    : undefined
  const lineViews: QuotationLineView[] = lines.map((l) => {
    const snap = fromJson<{ name?: string; skuCode?: string; strength?: string | null; schedule?: string | null; requiresPrescription?: boolean }>(l.product_snapshot_json, {})
    return {
      id: l.id,
      lineNo: l.line_no,
      productId: l.product_id,
      productName: snap.name ?? '',
      skuCode: snap.skuCode ?? '',
      strength: snap.strength ?? null,
      unitCode: l.unit_code,
      qtyUnits: Number(l.qty_units),
      qtyBase: Number(l.qty_base),
      unitMrpPaise: Number(l.unit_mrp_paise),
      unitPricePaise: Number(l.unit_price_paise),
      priceOverridden: Number(l.unit_price_paise) < Number(l.unit_mrp_paise),
      grossPaise: Number(l.gross_paise),
      discountPaise: Number(l.discount_paise),
      taxablePaise: Number(l.taxable_paise),
      taxRateBp: Number(l.tax_rate_bp),
      taxInclusive: l.tax_inclusive === 1,
      cgstPaise: Number(l.cgst_paise),
      sgstPaise: Number(l.sgst_paise),
      igstPaise: Number(l.igst_paise),
      lineTotalPaise: Number(l.line_total_paise),
      schedule: snap.schedule ?? null,
      requiresPrescription: Boolean(snap.requiresPrescription),
      notes: l.notes,
    }
  })
  const rxRequired = lineViews.some((l) => l.requiresPrescription)
  return {
    id: row.id,
    quoteNo: row.quote_no,
    status: row.status,
    state,
    expired: state === 'expired',
    customerId: row.customer_id,
    customer: { ...customer, id: row.customer_id },
    validFrom: row.valid_from,
    validUntil: row.valid_until,
    notes: row.notes,
    terms: row.terms,
    prescriptionId: row.prescription_id,
    lines: lineViews,
    totals: snapshot.totals,
    roundOff: Boolean(snapshot.roundOff),
    rxRequired,
    quotedTotalPaise: Number(row.quoted_total_paise),
    quotedTaxablePaise: Number(row.quoted_taxable_paise),
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    acceptedAt: row.accepted_at,
    acceptedBy: row.accepted_by,
    acceptanceNote: row.acceptance_note,
    convertedAt: row.converted_at,
    convertedBy: row.converted_by,
    convertedSaleId: row.converted_sale_id,
    convertedSale: sale ? { id: sale.id, invoiceNo: sale.invoice_no, totalPaise: Number(sale.total_paise), status: sale.status } : null,
    cancelledAt: row.cancelled_at,
    cancelledBy: row.cancelled_by,
    cancelReason: row.cancel_reason,
    canAccept: state === 'open',
    canConvert: state === 'accepted',
    canCancel: state === 'open' || state === 'accepted',
  }
}

function assertDateWindow(row: Pick<QuotationRow, 'valid_from' | 'valid_until'>, bizDate: string): void {
  if (bizDate < row.valid_from) {
    throw conflict('QUOTATION_NOT_YET_VALID', 'This quotation is not valid yet', { validFrom: row.valid_from, validUntil: row.valid_until, businessDate: bizDate })
  }
  if (bizDate > row.valid_until) {
    throw conflict('QUOTATION_EXPIRED', 'This quotation has expired; create a new quotation or re-quote at current prices', { validFrom: row.valid_from, validUntil: row.valid_until, businessDate: bizDate })
  }
}

/** Items sent to the shared pricing/quote engine for a quote (negotiated price only when below MRP). */
function quotedItemsFromLines(lines: QuotationLineRow[]): Array<{ productId: string; unitCode: string; qtyUnits: number; unitPricePaise?: number; discountPaise?: number }> {
  return lines.map((l) => ({
    productId: l.product_id,
    unitCode: l.unit_code,
    qtyUnits: Number(l.qty_units),
    ...(Number(l.unit_price_paise) < Number(l.unit_mrp_paise) ? { unitPricePaise: Number(l.unit_price_paise) } : {}),
    ...(Number(l.discount_paise) > 0 ? { discountPaise: Number(l.discount_paise) } : {}),
  }))
}

// ────────────────────────────────── CRUD ────────────────────────────────────

export interface QuotationFilters {
  status?: string
  customerId?: string
  q?: string
  limit?: number
  offset?: number
}

export function listQuotations(
  ctx: ServiceContext,
  filters: QuotationFilters = {},
): { items: QuotationView[]; total: number; limit: number; offset: number; businessDate: string } {
  assertPermission(ctx, 'catalog.read')
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const bizDate = businessDate(ctx)
  const where: string[] = ['store_id = ?']
  const params: unknown[] = [storeId]
  if (filters.status) {
    const allowed = ['open', 'accepted', 'converted', 'cancelled', 'expired', 'active']
    if (!allowed.includes(filters.status)) throw badRequest('VALIDATION_ERROR', `status must be one of: ${allowed.join(', ')}`)
    if (filters.status === 'expired') {
      where.push("status IN ('open','accepted') AND valid_until < ?")
      params.push(bizDate)
    } else if (filters.status === 'active') {
      where.push("status IN ('open','accepted') AND valid_from <= ? AND valid_until >= ?")
      params.push(bizDate, bizDate)
    } else {
      where.push('status = ?')
      params.push(filters.status)
    }
  }
  if (filters.customerId) {
    where.push('customer_id = ?')
    params.push(filters.customerId)
  }
  if (filters.q && filters.q.trim()) {
    const like = `%${filters.q.trim().replace(/[\\%_]/g, '\\$&')}%`
    where.push("(quote_no LIKE ? ESCAPE '\\' OR customer_snapshot_json LIKE ? ESCAPE '\\')")
    params.push(like, like)
  }
  const whereSql = where.join(' AND ')
  const total = (db.prepare(`SELECT COUNT(*) AS c FROM quotations WHERE ${whereSql}`).get(...(params as never[])) as { c: number }).c
  const { limit, offset } = pagination({ limit: filters.limit, offset: filters.offset })
  const rows = db
    .prepare(`SELECT * FROM quotations WHERE ${whereSql} ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`)
    .all(...(params as never[]), limit, offset) as unknown as QuotationRow[]
  return { items: rows.map((r) => buildQuotationView(ctx, r)), total, limit, offset, businessDate: bizDate }
}

export function getQuotation(ctx: ServiceContext, id: string): QuotationView {
  assertPermission(ctx, 'catalog.read')
  return buildQuotationView(ctx, getQuotationRow(ctx.db, ctx.actor.storeId, id))
}

function createQuotationInner(ctx: ServiceContext, input: QuotationCreateRequest, now: Date): QuotationView {
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const bizDate = businessDate(ctx)
  const validFrom = input.validFrom ?? bizDate
  const validUntil = input.validUntil
  if (!isIsoDate(validFrom) || !isIsoDate(validUntil)) throw badRequest('VALIDATION_ERROR', 'validFrom/validUntil must be real ISO dates (YYYY-MM-DD)')
  if (validUntil < validFrom) throw badRequest('QUOTATION_INVALID_RANGE', 'validUntil must be on or after validFrom', { validFrom, validUntil })
  const customer = getCustomerRow(db, storeId, input.customerId)
  if (!customer.active) throw conflict('CUSTOMER_INACTIVE', 'This customer is inactive and cannot receive a quotation', { customerId: customer.id })
  if (input.prescriptionId) {
    const rx = db.prepare('SELECT id FROM prescriptions WHERE id = ? AND store_id = ?').get(input.prescriptionId, storeId)
    if (!rx) throw notFound('Prescription')
  }
  const seen = new Set<string>()
  for (const line of input.items) {
    if (seen.has(line.productId)) throw badRequest('DUPLICATE_QUOTATION_LINE', 'A product can appear only once on a quotation; adjust its quantity instead', { productId: line.productId })
    seen.add(line.productId)
  }
  // Use the shared sale quote for exactly the same pricing, tax, lot-MRP, discount and rounding
  // rules as a real bill; no offers are auto-applied to an institutional quotation.
  const quote: QuoteView = quoteSale(ctx, {
    customerId: customer.id,
    items: input.items.map((line) => ({
      productId: line.productId,
      unitCode: line.unitCode,
      qtyUnits: line.qtyUnits,
      ...(line.unitPricePaise !== undefined ? { unitPricePaise: line.unitPricePaise } : {}),
      ...(line.discountPaise !== undefined ? { discountPaise: line.discountPaise } : {}),
    })),
    offerIds: [],
    roundOff: input.roundOff ?? false,
    ...(input.prescriptionId ? { prescriptionId: input.prescriptionId } : {}),
  })
  const snapshot: QuotationPricingSnapshot = {
    roundOff: input.roundOff ?? false,
    totals: quote.totals,
    lines: quote.lines.map((l) => ({
      productId: String(l.productId),
      unitCode: String(l.unitCode),
      qtyUnits: Number(l.qtyUnits),
      unitMrpPaise: Number(l.unitMrpPaise),
      unitPricePaise: Number(l.unitPricePaise),
      grossPaise: Number(l.grossPaise),
      discountPaise: Number(l.discountPaise),
      taxablePaise: Number(l.taxablePaise),
      lineTotalPaise: Number(l.lineTotalPaise),
      priceOverridden: Boolean(l.priceOverridden),
    })),
  }
  const count = (db.prepare('SELECT COUNT(*) AS c FROM quotations WHERE store_id = ?').get(storeId) as { c: number }).c
  const quoteNo = `QT-${String(count + 1).padStart(4, '0')}`
  const id = newId()
  const nowStr = now.toISOString()
  const customerSnapshot: QuotationView['customer'] = {
    id: customer.id,
    name: customer.name,
    type: customer.customer_type,
    customerCategory: customer.customer_category ?? null,
    phone: customer.phone ?? null,
    gstin: customer.gstin ?? null,
    stateCode: customer.state_code ?? null,
    address: customer.address ?? null,
  }
  db.prepare(
    `INSERT INTO quotations(id, store_id, quote_no, customer_id, customer_snapshot_json, status, valid_from, valid_until, notes, terms, prescription_id,
       pricing_snapshot_json, quoted_total_paise, quoted_taxable_paise, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id, storeId, quoteNo, customer.id, toJson(customerSnapshot), validFrom, validUntil, input.notes?.trim() || null, input.terms?.trim() || null,
    input.prescriptionId ?? null, toJson(snapshot), quote.totals.totalPaise, quote.totals.taxablePaise, ctx.actor.userId, nowStr, nowStr,
  )
  quote.lines.forEach((l, index) => {
    const product = getProduct(db, storeId, String(l.productId))
    const rule = getRuleForDate(db, storeId, product.id, bizDate)
    const inputLine = input.items.find((it) => it.productId === product.id)
    const productSnapshot = {
      name: product.name,
      skuCode: product.sku_code,
      strength: product.strength ?? null,
      category: product.category ?? null,
      schedule: rule?.schedule ?? null,
      requiresPrescription: Boolean(l.requiresPrescription),
    }
    db.prepare(
      `INSERT INTO quotation_lines(id, quotation_id, store_id, line_no, product_id, product_snapshot_json, unit_code, qty_units, qty_base, unit_mrp_paise,
         unit_price_paise, gross_paise, discount_paise, taxable_paise, tax_rate_bp, tax_inclusive, cgst_paise, sgst_paise, igst_paise, line_total_paise, notes, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      newId(), id, storeId, index + 1, product.id, toJson(productSnapshot), String(l.unitCode), Number(l.qtyUnits), Number(l.qtyBase),
      Number(l.unitMrpPaise), Number(l.unitPricePaise), Number(l.grossPaise), Number(l.discountPaise), Number(l.taxablePaise),
      Number(l.taxRateBp), l.taxInclusive ? 1 : 0, Number(l.cgstPaise), Number(l.sgstPaise), Number(l.igstPaise), Number(l.lineTotalPaise),
      inputLine?.notes?.trim() || null, nowStr,
    )
  })
  writeAudit(db, {
    storeId,
    actorUserId: ctx.actor.userId,
    action: 'quotation.created',
    entityType: 'quotation',
    entityId: id,
    after: {
      quoteNo,
      customerId: customer.id,
      validFrom,
      validUntil,
      quotedTotalPaise: quote.totals.totalPaise,
      lines: quote.lines.map((l) => ({ productId: l.productId, unitCode: l.unitCode, qtyUnits: l.qtyUnits, unitPricePaise: l.unitPricePaise, discountPaise: l.discountPaise })),
    },
    now,
  })
  return buildQuotationView(ctx, getQuotationRow(db, storeId, id))
}

export function createQuotation(ctx: ServiceContext, input: QuotationCreateRequest): QuotationView {
  assertPermission(ctx, 'quotation.manage')
  assertPermission(ctx, 'sale.create')
  const { idempotencyKey, ...payload } = input
  if (!idempotencyKey) {
    return withImmediate(ctx.db, () => createQuotationInner(ctx, input, ctx.now()))
  }
  return withIdempotentOperation(
    ctx.db,
    { storeId: ctx.actor.storeId, key: idempotencyKey, operationType: 'quotation.create', payload, now: ctx.now() },
    () => createQuotationInner(ctx, input, ctx.now()),
  )
}

export function updateQuotation(ctx: ServiceContext, id: string, input: QuotationUpdateRequest): QuotationView {
  assertPermission(ctx, 'quotation.manage')
  return withImmediate(ctx.db, () => {
    const db = ctx.db
    const storeId = ctx.actor.storeId
    const now = ctx.now()
    const row = getQuotationRow(db, storeId, id)
    if (row.status === 'converted') throw conflict('QUOTATION_ALREADY_CONVERTED', 'A converted quotation cannot be edited', { quotationId: id, convertedSaleId: row.converted_sale_id })
    if (row.status === 'cancelled') throw conflict('QUOTATION_CANCELLED', 'A cancelled quotation cannot be edited', { quotationId: id })
    if (row.status === 'accepted') throw conflict('QUOTATION_ACCEPTED_LOCKED', 'An accepted quotation is locked; cancel and issue a new quotation to change it', { quotationId: id })
    const validFrom = input.validFrom ?? row.valid_from
    const validUntil = input.validUntil ?? row.valid_until
    if (!isIsoDate(validFrom) || !isIsoDate(validUntil)) throw badRequest('VALIDATION_ERROR', 'validFrom/validUntil must be real ISO dates (YYYY-MM-DD)')
    if (validUntil < validFrom) throw badRequest('QUOTATION_INVALID_RANGE', 'validUntil must be on or after validFrom', { validFrom, validUntil })
    if (input.prescriptionId) {
      const rx = db.prepare('SELECT id FROM prescriptions WHERE id = ? AND store_id = ?').get(input.prescriptionId, storeId)
      if (!rx) throw notFound('Prescription')
    }
    const notes = input.notes === undefined ? row.notes : input.notes?.trim() || null
    const terms = input.terms === undefined ? row.terms : input.terms?.trim() || null
    const prescriptionId = input.prescriptionId === undefined ? row.prescription_id : input.prescriptionId ?? null
    db.prepare('UPDATE quotations SET valid_from = ?, valid_until = ?, notes = ?, terms = ?, prescription_id = ?, updated_at = ? WHERE id = ? AND store_id = ?').run(
      validFrom, validUntil, notes, terms, prescriptionId, now.toISOString(), id, storeId,
    )
    writeAudit(db, {
      storeId,
      actorUserId: ctx.actor.userId,
      action: 'quotation.updated',
      entityType: 'quotation',
      entityId: id,
      before: { validFrom: row.valid_from, validUntil: row.valid_until, notes: row.notes, terms: row.terms, prescriptionId: row.prescription_id },
      after: { validFrom, validUntil, notes, terms, prescriptionId },
      now,
    })
    return buildQuotationView(ctx, getQuotationRow(db, storeId, id))
  })
}

export function acceptQuotation(ctx: ServiceContext, id: string, input: QuotationAcceptRequest = {}): QuotationView {
  assertPermission(ctx, 'quotation.manage')
  return withImmediate(ctx.db, () => {
    const db = ctx.db
    const storeId = ctx.actor.storeId
    const now = ctx.now()
    const row = getQuotationRow(db, storeId, id)
    if (row.status === 'accepted') return buildQuotationView(ctx, row) // idempotent
    if (row.status === 'converted') throw conflict('QUOTATION_ALREADY_CONVERTED', 'This quotation has already been converted to an invoice', { quotationId: id, convertedSaleId: row.converted_sale_id })
    if (row.status === 'cancelled') throw conflict('QUOTATION_CANCELLED', 'A cancelled quotation cannot be accepted', { quotationId: id })
    assertDateWindow(row, businessDate(ctx))
    const nowStr = now.toISOString()
    db.prepare("UPDATE quotations SET status = 'accepted', accepted_at = ?, accepted_by = ?, acceptance_note = ?, updated_at = ? WHERE id = ? AND store_id = ? AND status = 'open'").run(
      nowStr, ctx.actor.userId, input.note?.trim() || null, nowStr, id, storeId,
    )
    const after = getQuotationRow(db, storeId, id)
    writeAudit(db, {
      storeId,
      actorUserId: ctx.actor.userId,
      action: 'quotation.accepted',
      entityType: 'quotation',
      entityId: id,
      before: { status: row.status },
      after: { status: 'accepted', acceptedAt: nowStr, acceptedBy: ctx.actor.userId, note: input.note?.trim() || null },
      now,
    })
    return buildQuotationView(ctx, after)
  })
}

export function cancelQuotation(ctx: ServiceContext, id: string, input: QuotationCancelRequest = {}): QuotationView {
  assertPermission(ctx, 'quotation.manage')
  return withImmediate(ctx.db, () => {
    const db = ctx.db
    const storeId = ctx.actor.storeId
    const now = ctx.now()
    const row = getQuotationRow(db, storeId, id)
    if (row.status === 'cancelled') return buildQuotationView(ctx, row)
    if (row.status === 'converted') throw conflict('QUOTATION_ALREADY_CONVERTED', 'A converted quotation cannot be cancelled; reverse the linked invoice through a sales return instead', { quotationId: id, convertedSaleId: row.converted_sale_id })
    const nowStr = now.toISOString()
    db.prepare("UPDATE quotations SET status = 'cancelled', cancelled_at = ?, cancelled_by = ?, cancel_reason = ?, updated_at = ? WHERE id = ? AND store_id = ?").run(
      nowStr, ctx.actor.userId, input.reason?.trim() || null, nowStr, id, storeId,
    )
    writeAudit(db, {
      storeId,
      actorUserId: ctx.actor.userId,
      action: 'quotation.cancelled',
      entityType: 'quotation',
      entityId: id,
      before: { status: row.status },
      after: { status: 'cancelled', reason: input.reason?.trim() || null },
      now,
    })
    return buildQuotationView(ctx, getQuotationRow(db, storeId, id))
  })
}

// ─────────────────────────────── Convert ────────────────────────────────────

export interface QuotationConvertResult {
  quotation: QuotationView
  sale: SaleView & { warnings?: Array<Record<string, unknown>> }
}

/**
 * POST /quotations/:id/convert — post a normal sale from an ACCEPTED quotation.
 * Revalidates validity, price/tax/rounding parity with the frozen quotation
 * snapshot, lot availability and the Rx gate before posting. One transaction +
 * idempotency key: a failure leaves the quotation accepted and posts nothing; a
 * replay returns the stored result; a new key on a converted quotation is 409.
 */
export function convertQuotation(ctx: ServiceContext, id: string, input: QuotationConvertRequest): QuotationConvertResult {
  assertPermission(ctx, 'quotation.manage')
  assertPermission(ctx, 'sale.create')
  const { idempotencyKey, ...payload } = input
  return withIdempotentOperation(
    ctx.db,
    { storeId: ctx.actor.storeId, key: idempotencyKey, operationType: 'quotation.convert', payload: { quotationId: id, ...payload }, now: ctx.now() },
    () => {
      const db = ctx.db
      const storeId = ctx.actor.storeId
      const bizDate = businessDate(ctx)
      const now = ctx.now()
      const row = getQuotationRow(db, storeId, id)
      if (row.status === 'converted') {
        throw conflict('QUOTATION_ALREADY_CONVERTED', 'This quotation has already been converted to an invoice', { quotationId: id, convertedSaleId: row.converted_sale_id, invoiceNo: row.converted_sale_id ? (db.prepare('SELECT invoice_no FROM sales WHERE id = ?').get(row.converted_sale_id) as { invoice_no?: string } | undefined)?.invoice_no : undefined })
      }
      if (row.status === 'cancelled') throw conflict('QUOTATION_CANCELLED', 'A cancelled quotation cannot be converted', { quotationId: id })
      // Validity is checked before the acceptance check so an expired quote always reports
      // QUOTATION_EXPIRED (never a misleading NOT_ACCEPTED); nothing is posted either way.
      assertDateWindow(row, bizDate)
      if (row.status === 'open') {
        throw conflict('QUOTATION_NOT_ACCEPTED', 'The quotation must be accepted by the customer before it can be converted into an invoice', { quotationId: id, status: row.status })
      }
      const lines = getQuotationLines(db, id)
      const items = quotedItemsFromLines(lines)
      const prescriptionId = input.prescriptionId ?? row.prescription_id ?? undefined
      const offerIds: string[] = [] // a quotation's negotiated price/discount is the agreed pricing; never auto-apply offers
      const roundOff = Boolean(fromJson<QuotationPricingSnapshot>(row.pricing_snapshot_json, { roundOff: false } as QuotationPricingSnapshot).roundOff)

      // 1. Revalidate current price / tax / lot basis through the same quote engine a sale uses.
      let current: QuoteView
      try {
        current = quoteSale(ctx, {
          customerId: row.customer_id,
          items,
          offerIds,
          roundOff,
          ...(prescriptionId ? { prescriptionId } : {}),
        })
      } catch (error) {
        if (error instanceof AppError && (error.code === 'PRICE_ABOVE_MRP' || error.code === 'INVALID_PRICE' || error.code === 'DISCOUNT_EXCEEDS_GROSS')) {
          throw conflict('QUOTATION_PRICE_CHANGED', 'The quoted price basis is no longer valid at current catalogue prices/MRP; re-quote before billing', { quotationId: id, cause: error.code, detail: error.details ?? null })
        }
        throw error
      }
      const changed: Array<{ lineId: string; lineNo: number; productId: string; field: string; quoted: number | null; current: number | null }> = []
      const quoteLines = current.lines
      const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
      if (quoteLines.length !== lines.length) {
        changed.push({ lineId: 'bill', lineNo: 0, productId: '', field: 'lineCount', quoted: lines.length, current: quoteLines.length })
      } else {
        lines.forEach((stored, index) => {
          const nowLine = quoteLines[index]
          const checks: Array<[string, number, number | null]> = [
            ['unitPricePaise', Number(stored.unit_price_paise), num(nowLine?.unitPricePaise)],
            ['grossPaise', Number(stored.gross_paise), num(nowLine?.grossPaise)],
            ['discountPaise', Number(stored.discount_paise), num(nowLine?.discountPaise)],
            ['taxablePaise', Number(stored.taxable_paise), num(nowLine?.taxablePaise)],
            // Tax basis/split must match exactly too: a rate or inclusive/exclusive change, or an
            // inter-state vs intra-state change (IGST vs CGST+SGST), can keep the same line/bill
            // total while changing the tax liability — it must not slip through the revalidation.
            ['taxRateBp', Number(stored.tax_rate_bp), num(nowLine?.taxRateBp)],
            ['taxInclusive', Number(stored.tax_inclusive), typeof nowLine?.taxInclusive === 'boolean' ? (nowLine.taxInclusive ? 1 : 0) : null],
            ['cgstPaise', Number(stored.cgst_paise), num(nowLine?.cgstPaise)],
            ['sgstPaise', Number(stored.sgst_paise), num(nowLine?.sgstPaise)],
            ['igstPaise', Number(stored.igst_paise), num(nowLine?.igstPaise)],
            ['lineTotalPaise', Number(stored.line_total_paise), num(nowLine?.lineTotalPaise)],
          ]
          for (const [field, quoted, currentValue] of checks) {
            if (currentValue !== quoted) {
              changed.push({ lineId: stored.id, lineNo: stored.line_no, productId: stored.product_id, field, quoted, current: currentValue })
            }
          }
        })
      }
      if (current.totals.totalPaise !== Number(row.quoted_total_paise)) {
        changed.push({ lineId: 'bill', lineNo: 0, productId: '', field: 'totalPaise', quoted: Number(row.quoted_total_paise), current: current.totals.totalPaise })
      }
      if (changed.length > 0) {
        throw conflict('QUOTATION_PRICE_CHANGED', 'Prices, tax rate/split, discount basis or rounding changed since this quotation was issued; re-quote before billing', {
          quotationId: id,
          quoteNo: row.quote_no,
          quotedTotalPaise: Number(row.quoted_total_paise),
          currentTotalPaise: current.totals.totalPaise,
          changed,
        })
      }
      // 2. Prescription gate (the sale commit repeats it as the final authority).
      if (!current.rx.ok && current.rx.error) {
        throw conflict(current.rx.error.code, current.rx.error.message ?? 'A verified prescription is required before this quotation can be billed', {
          quotationId: id,
          rx: current.rx.error,
        })
      }

      // 3. Post the normal sale with the quotation's negotiated price/discount and tenders.
      const salePayload: SaleRequest = {
        idempotencyKey: `${idempotencyKey}:sale`.slice(0, 200),
        customerId: row.customer_id,
        items,
        offerIds,
        roundOff,
        prescriptionId,
        notes: `${input.notes?.trim() ? `${input.notes.trim()} — ` : ''}Quotation ${row.quote_no}${row.notes ? ` — ${row.notes}` : ''}`,
        shiftId: input.shiftId,
        tenders: input.tenders,
      }
      const sale = createSale(ctx, salePayload)
      const saleId = sale.sale.id as string
      const nowStr = now.toISOString()
      db.prepare('UPDATE sales SET quotation_id = ? WHERE id = ? AND store_id = ?').run(id, saleId, storeId)
      db.prepare("UPDATE quotations SET status = 'converted', converted_at = ?, converted_by = ?, converted_sale_id = ?, updated_at = ? WHERE id = ? AND store_id = ? AND status = 'accepted'").run(
        nowStr, ctx.actor.userId, saleId, nowStr, id, storeId,
      )
      writeAudit(db, {
        storeId,
        actorUserId: ctx.actor.userId,
        action: 'quotation.converted',
        entityType: 'quotation',
        entityId: id,
        before: { status: 'accepted' },
        after: { status: 'converted', saleId, invoiceNo: sale.sale.invoice_no, totalPaise: Number(sale.sale.total_paise), convertedAt: nowStr },
        now,
      })
      const view = buildQuotationView(ctx, getQuotationRow(db, storeId, id))
      // Re-read the sale so the response carries the quotation link written above.
      return { quotation: view, sale: getSale(ctx, saleId) }
    },
  )
}
