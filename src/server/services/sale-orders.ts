/**
 * STK-02 (#138) — B2B customer sale orders, delivery challans and partial invoicing.
 *
 * One connected outbound workflow on top of the merged STK-01 wholesale pricing, shared
 * reservations, FEFO allocation, `createSale`/`postSale`, tender/credit/ledger, returns and void:
 *
 *   draft <-> on_hold -> confirmed -> partially_fulfilled -> completed
 *                         \-> cancelled (remaining released)     \-> expired (lazy, releases holds)
 *
 * Domain decisions (synthetic; owner/accountant validation remains open):
 * - An order snapshots an approved STK-01 wholesale quote (PTR/party/company basis + rule, paid+free
 *   trade scheme, scheme GST policy + reference, tax and totals). It is NOT stock, a tax invoice or
 *   a receivable. Confirmed orders can be reserved (shared `reservations`, source_type='sale_order')
 *   and reprinted/indexed; editing is only allowed while draft/on hold.
 * - A delivery challan is a delivery document only. Issuing it snapshots chosen/eligible lots and
 *   dispatched quantity (and tops up the order's shared reservations if needed). It does NOT move
 *   stock, create a taxable supply or write a ledger entry and is labelled NOT A TAX INVOICE.
 *   Stock leaves saleable, COGS/tax and payable/receivable arise exactly once at the linked invoice
 *   (`createSale` on the existing path). The invoice consumes order reservations via `reservationIds`.
 * - Invoicing from the order/challan is partial or full: requested paid/free quantities are checked
 *   against remaining ordered quantities and (for challan invoices) against the challan's
 *   delivered-not-yet-invoiced quantities; every invoice line is linked append-only to its order line
 *   and optional challan (`sale_order_sale_lines`, UNIQUE sale_line_id → no double link). Reusing an
 *   invoice link on another order is impossible (sale_id unique in `sale_order_sales`).
 * - Pricing is revalidated at invoice time against the order snapshot (unit price, basis, rule,
 *   scheme, policy/reference, tax rate & inclusive flag, MRP). Any drift is `ORDER_PRICE_CHANGED`
 *   (409) with changed fields; `reprice` explicitly records a new quote (only before any invoice).
 * - Voiding/returning a linked invoice reopens the remaining order quantity (reconciled on read);
 *   the challan dispatch history remains. Linked reversals use the existing owner void / returns
 *   permissions; challan cancellation is owner-only (`sale.void`) and blocked once invoiced.
 * - Cancelling/expiring an order (or explicit release) releases its active shared reservations.
 * - Phone/message-sourced orders record `source` + optional `sourceReference` only; no consent,
 *   payment or automatic promise is inferred from the message (same privacy boundary as CRM-04).
 * - RBAC: `sale_order.manage` (owner, pharmacist, cashier) for order/challan writes; invoicing also
 *   needs `sale.create`; order/challan reads use `catalog.read`; challan cancel uses `sale.void`
 *   (owner-only); existing sale.void / return.create / return.disposition govern invoice reversals.
 */
import { z } from 'zod'
import type { Db } from '../db'
import { newId, toJson, fromJson, withImmediate, withIdempotentOperation, pagination } from '../db'
import type { ServiceContext } from '../context'
import { assertPermission, businessDate } from '../context'
import { writeAudit } from '../audit'
import { badRequest, conflict, notFound } from '../../shared/errors'
import { isIsoDate } from '../../shared/dates'
import { getCustomerRow } from './customers'
import { getProduct, getProductUnits, listEligibleLots, moveStockState } from './inventory-core'
import { expireStaleReservations } from './inventory'
import { quoteSale, createSale, type SaleRequest, type SaleView, type QuoteView } from './sales'

// ──────────────────────────────── Constants & schemas ─────────────────────────────────────────

export const SALE_ORDER_SOURCES = ['counter', 'phone', 'whatsapp', 'sms', 'other'] as const
export const SALE_ORDER_DELIVERY_TYPES = ['delivery', 'pickup'] as const
export const SALE_ORDER_STATUSES = ['draft', 'on_hold', 'confirmed', 'partially_fulfilled', 'completed', 'cancelled', 'expired'] as const
export type SaleOrderSource = (typeof SALE_ORDER_SOURCES)[number]
export type SaleOrderStatus = (typeof SALE_ORDER_STATUSES)[number]

const orderItemSchema = z.object({
  productId: z.string().trim().min(1).max(100),
  unitCode: z.string().trim().min(1).max(40),
  qtyUnits: z.number().int().positive().max(100000),
  tradeSchemeId: z.string().trim().min(1).max(100).optional().nullable(),
  freeQtyUnits: z.number().int().nonnegative().max(100000).optional(),
  manualRatePaise: z.number().int().nonnegative().optional(),
  overrideReason: z.string().trim().max(300).optional().nullable(),
  notes: z.string().trim().max(300).optional().nullable(),
})

const orderCoreSchema = z.object({
  customerId: z.string().trim().min(1).max(100),
  source: z.enum(SALE_ORDER_SOURCES).optional(),
  sourceReference: z.string().trim().max(120).optional().nullable(),
  requestedDate: z.string().trim().optional().nullable(),
  expiresOn: z.string().trim().optional().nullable(),
  reference: z.string().trim().max(120).optional().nullable(),
  deliveryType: z.enum(SALE_ORDER_DELIVERY_TYPES).optional(),
  deliveryNote: z.string().trim().max(500).optional().nullable(),
  notes: z.string().trim().max(1000).optional().nullable(),
  items: z.array(orderItemSchema).min(1).max(100),
})

export const saleOrderCreateSchema = orderCoreSchema.extend({
  idempotencyKey: z.string().trim().min(1).max(200),
})

export const saleOrderUpdateSchema = orderCoreSchema.partial().extend({
  items: z.array(orderItemSchema).min(1).max(100).optional(),
})

export const saleOrderCancelSchema = z.object({
  reason: z.string().trim().min(1).max(400),
})

export const saleOrderReserveSchema = z.object({
  allowPartial: z.boolean().optional(),
  items: z
    .array(
      z.object({
        orderLineId: z.string().trim().min(1).max(100),
        qtyUnits: z.number().int().nonnegative().max(100000).optional(),
        freeQtyUnits: z.number().int().nonnegative().max(100000).optional(),
      }),
    )
    .max(100)
    .optional(),
})

const challanItemSchema = z.object({
  orderLineId: z.string().trim().min(1).max(100),
  qtyUnits: z.number().int().nonnegative().max(100000),
  freeQtyUnits: z.number().int().nonnegative().max(100000).optional(),
})

export const deliveryChallanCreateSchema = z.object({
  idempotencyKey: z.string().trim().min(1).max(200),
  items: z.array(challanItemSchema).min(1).max(100).optional(),
  challanDate: z.string().trim().optional().nullable(),
  receivedBy: z.string().trim().max(120).optional().nullable(),
  vehicleRef: z.string().trim().max(120).optional().nullable(),
  deliveryNote: z.string().trim().max(500).optional().nullable(),
  notes: z.string().trim().max(1000).optional().nullable(),
})

export const deliveryChallanCancelSchema = z.object({
  reason: z.string().trim().min(1).max(400),
})

const invoiceItemSchema = z.object({
  orderLineId: z.string().trim().min(1).max(100),
  qtyUnits: z.number().int().nonnegative().max(100000),
  freeQtyUnits: z.number().int().nonnegative().max(100000).optional(),
})

const invoiceTenderSchema = z.object({
  mode: z.enum(['cash', 'upi', 'card', 'credit']),
  amountPaise: z.number().int().positive(),
  tenderedPaise: z.number().int().nonnegative().optional(),
  reference: z.string().trim().max(120).optional().nullable(),
  status: z.enum(['pending', 'confirmed']).optional(),
})

export const saleOrderInvoicePreviewSchema = z.object({
  items: z.array(invoiceItemSchema).min(1).max(100).optional(),
  challanId: z.string().trim().min(1).max(100).optional().nullable(),
  roundOff: z.boolean().optional(),
})

export const saleOrderInvoiceSchema = saleOrderInvoicePreviewSchema.extend({
  idempotencyKey: z.string().trim().min(1).max(200),
  tenders: z.array(invoiceTenderSchema).min(1).max(20),
  shiftId: z.string().trim().min(1).optional(),
  prescriptionId: z.string().trim().min(1).optional(),
  notes: z.string().trim().max(1000).optional().nullable(),
})

export type SaleOrderItemInput = z.infer<typeof orderItemSchema>
export type SaleOrderCreateInput = z.infer<typeof saleOrderCreateSchema>
export type SaleOrderUpdateInput = z.infer<typeof saleOrderUpdateSchema>
export type SaleOrderReserveInput = z.infer<typeof saleOrderReserveSchema>
export type DeliveryChallanCreateInput = z.infer<typeof deliveryChallanCreateSchema>
export type SaleOrderInvoicePreviewInput = z.infer<typeof saleOrderInvoicePreviewSchema>
export type SaleOrderInvoiceInput = z.infer<typeof saleOrderInvoiceSchema>

// ──────────────────────────────── Internal helpers ────────────────────────────────────────────

interface OrderRow {
  id: string
  store_id: string
  order_no: string
  customer_id: string
  customer_snapshot_json: string
  status: SaleOrderStatus
  source: SaleOrderSource
  source_reference: string | null
  requested_date: string
  expires_on: string | null
  reference: string | null
  delivery_type: 'delivery' | 'pickup'
  delivery_note: string | null
  notes: string | null
  sale_mode: 'wholesale'
  wholesale_policy: string | null
  wholesale_policy_reference: string | null
  pricing_snapshot_json: string
  gross_paise: number
  discount_paise: number
  taxable_paise: number
  cgst_paise: number
  sgst_paise: number
  igst_paise: number
  roundoff_paise: number
  total_paise: number
  quoted_at: string
  confirmed_at: string | null
  confirmed_by: string | null
  cancelled_at: string | null
  cancelled_by: string | null
  cancel_reason: string | null
  created_by: string
  created_at: string
  updated_by: string | null
  updated_at: string
}

interface OrderLineRow {
  id: string
  order_id: string
  store_id: string
  line_no: number
  product_id: string
  product_snapshot_json: string
  unit_code: string
  unit_factor: number
  qty_units: number
  free_qty_units: number
  paid_qty_base: number
  free_qty_base: number
  qty_base: number
  unit_price_paise: number
  unit_mrp_paise: number
  price_basis: string | null
  price_rule_id: string | null
  price_rule_code: string | null
  price_rule_name: string | null
  price_rule_rate_paise: number | null
  price_rule_rate_unit: string | null
  price_rule_discount_bp: number | null
  trade_scheme_id: string | null
  trade_scheme_code: string | null
  trade_scheme_name: string | null
  scheme_gst_policy: string | null
  override_reason: string | null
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
  updated_at: string
}

interface ChallanRow {
  id: string
  store_id: string
  challan_no: string
  order_id: string
  customer_id: string
  customer_snapshot_json: string
  business_date: string
  delivery_type: 'delivery' | 'pickup'
  delivery_note: string | null
  received_by: string | null
  vehicle_ref: string | null
  notes: string | null
  status: 'issued' | 'cancelled'
  issued_by: string
  issued_at: string
  cancelled_by: string | null
  cancelled_at: string | null
  cancel_reason: string | null
  created_at: string
  updated_at: string
}

interface ReservationAllocation {
  reservationId: string
  lotId: string
  batchNo: string
  expiryDate: string
  qtyBase: number
}

const cleanText = (value: unknown, max: number): string | null => {
  if (value === null || value === undefined) return null
  const text = String(value).trim()
  if (!text) return null
  return text.slice(0, max)
}

function assertManage(ctx: ServiceContext): void {
  assertPermission(ctx, 'sale_order.manage')
}

function loadOrder(db: Db, storeId: string, orderId: string): OrderRow {
  const row = db.prepare('SELECT * FROM sale_orders WHERE id = ? AND store_id = ?').get(orderId, storeId) as OrderRow | undefined
  if (!row) throw notFound('Sale order')
  return row
}

function loadOrderLines(db: Db, orderId: string): OrderLineRow[] {
  return db.prepare('SELECT * FROM sale_order_lines WHERE order_id = ? ORDER BY line_no, id').all(orderId) as unknown as OrderLineRow[]
}

function loadChallanRow(db: Db, storeId: string, challanId: string): ChallanRow {
  const row = db.prepare('SELECT * FROM delivery_challans WHERE id = ? AND store_id = ?').get(challanId, storeId) as ChallanRow | undefined
  if (!row) throw notFound('Delivery challan')
  return row
}

/** Next numbered document per store (`B2B-0001`, `DC-0001`) — caller is inside a write transaction. */
function nextDocNo(db: Db, storeId: string, table: 'sale_orders' | 'delivery_challans', column: 'order_no' | 'challan_no', prefix: string): string {
  const rows = db.prepare(`SELECT ${column} AS no FROM ${table} WHERE store_id = ?`).all(storeId) as Array<{ no: string }>
  let max = 0
  for (const row of rows) {
    const match = /-(\d+)$/.exec(String(row.no))
    if (match) max = Math.max(max, Number(match[1]))
  }
  return `${prefix}-${String(max + 1).padStart(4, '0')}`
}

function productSnapshot(db: Db, storeId: string, productId: string, unitCode: string, quoteLine: Record<string, any>): Record<string, unknown> {
  const product = getProduct(db, storeId, productId)
  const unit = getProductUnits(db, productId).find((u) => u.code === unitCode)
  return {
    id: product.id,
    skuCode: product.sku_code,
    name: product.name,
    brand: product.brand,
    manufacturer: product.manufacturer,
    strength: product.strength,
    packSizeBase: product.pack_size_base,
    packLabel: product.pack_label,
    baseUnitLabel: product.base_unit_label,
    unitCode,
    unitLabel: unit?.label ?? unitCode,
    unitFactor: unit?.factor_to_base ?? 1,
    hsn: quoteLine.hsn ?? null,
    schedule: quoteLine.schedule ?? null,
    requiresPrescription: Boolean(quoteLine.requiresPrescription),
    h1: Boolean(quoteLine.h1),
  }
}

function parseCustomerSnapshot(row: { id: string; name: string; phone: string | null; gstin: string | null; customer_type: string; customer_category: string | null; state_code: string | null; address: string | null }): Record<string, unknown> {
  return {
    id: row.id,
    name: row.name,
    phone: row.phone,
    gstin: row.gstin,
    customerType: row.customer_type,
    customerCategory: row.customer_category,
    stateCode: row.state_code,
    address: row.address,
  }
}

/** Build the STK-01 wholesale quote request for order items. */
function toQuoteItems(items: SaleOrderItemInput[]): Array<Record<string, unknown>> {
  return items.map((item) => ({
    productId: item.productId,
    unitCode: item.unitCode,
    qtyUnits: item.qtyUnits,
    ...(item.tradeSchemeId ? { tradeSchemeId: item.tradeSchemeId } : {}),
    ...(item.freeQtyUnits !== undefined ? { freeQtyUnits: item.freeQtyUnits } : {}),
    ...(item.manualRatePaise !== undefined ? { manualRatePaise: item.manualRatePaise } : {}),
    ...(item.overrideReason ? { overrideReason: item.overrideReason } : {}),
  }))
}

function quoteOrder(ctx: ServiceContext, customerId: string, items: SaleOrderItemInput[]): QuoteView {
  const customer = getCustomerRow(ctx.db, ctx.actor.storeId, customerId)
  if (!customer.active) throw conflict('CUSTOMER_INACTIVE', 'This customer is inactive and cannot place a sale order', { customerId })
  const quote = quoteSale(ctx, { customerId, saleMode: 'wholesale', items: toQuoteItems(items) as never }, { allowShortage: true })
  if (!quote.wholesale) throw badRequest('WHOLESALE_MODE_REQUIRED', 'Sale orders use explicit wholesale pricing')
  return quote
}

function buildOrderLinesFromQuote(
  db: Db,
  storeId: string,
  orderId: string,
  nowIso: string,
  items: SaleOrderItemInput[],
  quote: QuoteView,
): Array<Record<string, unknown>> {
  if (quote.lines.length !== items.length) throw badRequest('VALIDATION_ERROR', 'Quote lines did not match order items')
  const wholesale = quote.wholesale!
  return quote.lines.map((raw, index) => {
    const ql = raw as Record<string, any>
    const w = wholesale.lines[index]
    const item = items[index]
    const unit = getProductUnits(db, ql.productId).find((u) => u.code === ql.unitCode)
    if (!unit) throw conflict('UNKNOWN_UNIT', `Unit ${ql.unitCode} is not configured for this product`, { productId: ql.productId })
    const paidQtyUnits = Number(w.paidQtyUnits)
    const freeQtyUnits = Number(w.freeQtyUnits)
    const paidQtyBase = Number(w.paidQtyBase)
    const freeQtyBase = Number(w.freeQtyBase)
    return {
      id: newId(),
      order_id: orderId,
      store_id: storeId,
      line_no: index + 1,
      product_id: ql.productId,
      product_snapshot_json: toJson(productSnapshot(db, storeId, ql.productId, ql.unitCode, ql)),
      unit_code: ql.unitCode,
      unit_factor: unit.factor_to_base,
      qty_units: paidQtyUnits,
      free_qty_units: freeQtyUnits,
      paid_qty_base: paidQtyBase,
      free_qty_base: freeQtyBase,
      qty_base: Number(w.totalQtyBase),
      unit_price_paise: Number(ql.unitPricePaise),
      unit_mrp_paise: Number(ql.unitMrpPaise),
      price_basis: w.basis,
      price_rule_id: w.rule?.id ?? null,
      price_rule_code: w.rule?.code ?? null,
      price_rule_name: w.rule?.name ?? null,
      price_rule_rate_paise: w.rule?.ratePaise ?? null,
      price_rule_rate_unit: w.rule?.rateUnitCode ?? null,
      price_rule_discount_bp: w.rule?.discountBp ?? null,
      trade_scheme_id: w.scheme?.id ?? null,
      trade_scheme_code: w.scheme?.code ?? null,
      trade_scheme_name: w.scheme?.name ?? null,
      scheme_gst_policy: w.scheme ? (wholesale.policy.schemeGstPolicy ?? null) : null,
      override_reason: w.override?.reason ?? null,
      gross_paise: Number(ql.grossPaise),
      discount_paise: Number(ql.discountPaise),
      taxable_paise: Number(ql.taxablePaise),
      tax_rate_bp: Number(ql.taxRateBp),
      tax_inclusive: ql.taxInclusive ? 1 : 0,
      cgst_paise: Number(ql.cgstPaise),
      sgst_paise: Number(ql.sgstPaise),
      igst_paise: Number(ql.igstPaise),
      line_total_paise: Number(ql.lineTotalPaise),
      notes: cleanText(item.notes, 300),
      created_at: nowIso,
      updated_at: nowIso,
    }
  })
}

function insertOrderLines(db: Db, rows: Array<Record<string, unknown>>): void {
  const stmt = db.prepare(
    `INSERT INTO sale_order_lines(id, order_id, store_id, line_no, product_id, product_snapshot_json, unit_code, unit_factor, qty_units, free_qty_units, paid_qty_base, free_qty_base, qty_base, unit_price_paise, unit_mrp_paise, price_basis, price_rule_id, price_rule_code, price_rule_name, price_rule_rate_paise, price_rule_rate_unit, price_rule_discount_bp, trade_scheme_id, trade_scheme_code, trade_scheme_name, scheme_gst_policy, override_reason, gross_paise, discount_paise, taxable_paise, tax_rate_bp, tax_inclusive, cgst_paise, sgst_paise, igst_paise, line_total_paise, notes, created_at, updated_at)
     VALUES (@id, @order_id, @store_id, @line_no, @product_id, @product_snapshot_json, @unit_code, @unit_factor, @qty_units, @free_qty_units, @paid_qty_base, @free_qty_base, @qty_base, @unit_price_paise, @unit_mrp_paise, @price_basis, @price_rule_id, @price_rule_code, @price_rule_name, @price_rule_rate_paise, @price_rule_rate_unit, @price_rule_discount_bp, @trade_scheme_id, @trade_scheme_code, @trade_scheme_name, @scheme_gst_policy, @override_reason, @gross_paise, @discount_paise, @taxable_paise, @tax_rate_bp, @tax_inclusive, @cgst_paise, @sgst_paise, @igst_paise, @line_total_paise, @notes, @created_at, @updated_at)`,
  )
  for (const row of rows) stmt.run(row as never)
}

function totalsFromQuote(quote: QuoteView): { gross: number; discount: number; taxable: number; cgst: number; sgst: number; igst: number; roundoff: number; total: number } {
  const t = quote.totals as Record<string, any>
  return {
    gross: Number(t.grossPaise ?? 0),
    discount: Number(t.discountPaise ?? 0),
    taxable: Number(t.taxablePaise ?? 0),
    cgst: Number(t.cgstPaise ?? 0),
    sgst: Number(t.sgstPaise ?? 0),
    igst: Number(t.igstPaise ?? 0),
    roundoff: Number(t.roundoffPaise ?? 0),
    total: Number(t.totalPaise ?? 0),
  }
}

function itemsFromLines(lines: OrderLineRow[]): SaleOrderItemInput[] {
  return lines.map((line) => ({
    productId: line.product_id,
    unitCode: line.unit_code,
    qtyUnits: Number(line.qty_units),
    ...(line.trade_scheme_id ? { tradeSchemeId: line.trade_scheme_id } : {}),
    ...(Number(line.free_qty_units) > 0 || line.trade_scheme_id ? { freeQtyUnits: Number(line.free_qty_units) } : {}),
    ...(line.price_basis === 'manual_override'
      ? { manualRatePaise: Number(line.unit_price_paise), overrideReason: line.override_reason ?? 'Order negotiation' }
      : {}),
    ...(line.notes ? { notes: line.notes } : {}),
  }))
}

// ──────────────────────────────── Fulfilment reconciliation ───────────────────────────────────

interface OrderLineProgress {
  line: OrderLineRow
  orderedPaidBase: number
  orderedFreeBase: number
  invoicedPaidBase: number
  invoicedFreeBase: number
  deliveredPaidBase: number
  deliveredFreeBase: number
  challanInvoicedPaidBase: number
  challanInvoicedFreeBase: number
  deliveredOpenPaidBase: number
  deliveredOpenFreeBase: number
  deliveredOpenTotalBase: number
  undeliveredPaidBase: number
  undeliveredFreeBase: number
  undeliveredTotalBase: number
  reservedBase: number
  remainingPaidBase: number
  remainingFreeBase: number
  remainingTotalBase: number
  deliveredTotalBase: number
  shortageBase: number
  paidFactor: number
}

interface OrderProgress {
  lines: OrderLineProgress[]
  anyInvoiced: boolean
  allInvoiced: boolean
  deliveredOpenPaidBase: number
  deliveredOpenFreeBase: number
  deliveredOpenBase: number
}

/** Net posted-invoice quantities for order links: voided sales are 0; returns are subtracted by kind. */
function loadLinkNets(db: Db, storeId: string, orderId?: string): Array<Record<string, any>> {
  const baseSelect = `SELECT sol.id, sol.order_line_id, sol.sale_id, sol.sale_line_id, sol.challan_id, sol.qty_units, sol.free_qty_units, sol.paid_qty_base, sol.free_qty_base, sol.qty_base,
       s.status AS sale_status, s.invoice_no, s.business_date, s.total_paise, s.sold_at
    FROM sale_order_sale_lines sol JOIN sales s ON s.id = sol.sale_id AND s.store_id = sol.store_id
    WHERE sol.store_id = ?`
  const rows = (
    orderId
      ? db.prepare(`${baseSelect} AND sol.order_id = ? ORDER BY sol.created_at ASC, sol.rowid ASC`).all(storeId, orderId)
      : db.prepare(`${baseSelect} ORDER BY sol.created_at ASC, sol.rowid ASC`).all(storeId)
  ) as Array<Record<string, any>>
  const returns = db
    .prepare(
      `SELECT srl.sale_line_id, srl.qty_base, srl.return_kind
       FROM sale_return_lines srl JOIN sales s ON s.id = srl.sale_id AND s.store_id = s.store_id
       WHERE s.store_id = ? AND s.status = 'posted'`,
    )
    .all(storeId) as Array<{ sale_line_id: string; qty_base: number; return_kind: string }>
  const returnedPaid = new Map<string, number>()
  const returnedFree = new Map<string, number>()
  for (const r of returns) {
    const map = r.return_kind === 'free' ? returnedFree : returnedPaid
    map.set(r.sale_line_id, (map.get(r.sale_line_id) ?? 0) + Number(r.qty_base))
  }
  return rows.map((r) => {
    const posted = r.sale_status === 'posted'
    const paid = Number(r.paid_qty_base ?? Number(r.qty_base) - Number(r.free_qty_base ?? 0))
    const free = Number(r.free_qty_base ?? 0)
    const netPaidBase = posted ? Math.max(0, paid - (returnedPaid.get(r.sale_line_id) ?? 0)) : 0
    const netFreeBase = posted ? Math.max(0, free - (returnedFree.get(r.sale_line_id) ?? 0)) : 0
    return { ...r, paid_qty_base: paid, free_qty_base: free, netPaidBase, netFreeBase, netQtyBase: netPaidBase + netFreeBase }
  })
}

/** Order-owned shared holds (source_type='sale_order'); excludes delivery-challan pins. */
function activeOrderReservations(db: Db, storeId: string, orderId: string, productId?: string): Array<{ id: string; lot_id: string; product_id: string; qty_base: number; expires_at: string | null; created_at: string }> {
  if (productId) {
    return db
      .prepare("SELECT id, lot_id, product_id, qty_base, expires_at, created_at FROM reservations WHERE store_id = ? AND source_type = 'sale_order' AND source_id = ? AND product_id = ? AND status = 'active' ORDER BY created_at ASC, rowid ASC")
      .all(storeId, orderId, productId) as never
  }
  return db
    .prepare("SELECT id, lot_id, product_id, qty_base, expires_at, created_at FROM reservations WHERE store_id = ? AND source_type = 'sale_order' AND source_id = ? AND status = 'active' ORDER BY created_at ASC, rowid ASC")
    .all(storeId, orderId) as never
}

/** Delivery pins: reserved rows owned by an issued delivery challan (protected from order release/re-pick). */
function activeChallanPins(db: Db, storeId: string, challanId: string, productId?: string): Array<{ id: string; lot_id: string; product_id: string; qty_base: number; expires_at: string | null; created_at: string }> {
  if (productId) {
    return db
      .prepare("SELECT id, lot_id, product_id, qty_base, expires_at, created_at FROM reservations WHERE store_id = ? AND source_type = 'delivery_challan' AND source_id = ? AND product_id = ? AND status = 'active' ORDER BY created_at ASC, rowid ASC")
      .all(storeId, challanId, productId) as never
  }
  return db
    .prepare("SELECT id, lot_id, product_id, qty_base, expires_at, created_at FROM reservations WHERE store_id = ? AND source_type = 'delivery_challan' AND source_id = ? AND status = 'active' ORDER BY created_at ASC, rowid ASC")
    .all(storeId, challanId) as never
}

function activeDeliveryPinsForOrder(db: Db, storeId: string, orderId: string): Array<{ id: string; lot_id: string; product_id: string; qty_base: number; expires_at: string | null; created_at: string; challan_id: string }> {
  return db
    .prepare(
      `SELECT r.id, r.lot_id, r.product_id, r.qty_base, r.expires_at, r.created_at, r.source_id AS challan_id
       FROM reservations r JOIN delivery_challans dc ON dc.id = r.source_id AND dc.store_id = r.store_id
       WHERE r.store_id = ? AND r.source_type = 'delivery_challan' AND r.status = 'active' AND dc.order_id = ? ORDER BY r.created_at ASC, r.rowid ASC`,
    )
    .all(storeId, orderId) as never
}

/** Net invoiced/delivered/reserved quantities for every order line from authoritative sources. */
function computeProgress(db: Db, storeId: string, orderId: string): OrderProgress {
  const lines = loadOrderLines(db, orderId)
  const links = loadLinkNets(db, storeId, orderId)
  // Invoiced base per line: posted invoices net of returns by kind. Delivered-via-challan: same net basis.
  const invoicedByLine = new Map<string, { paid: number; free: number }>()
  const challanInvoicedByLine = new Map<string, { paid: number; free: number }>()
  for (const link of links) {
    if (link.sale_status !== 'posted') continue
    const agg = invoicedByLine.get(link.order_line_id) ?? { paid: 0, free: 0 }
    agg.paid += link.netPaidBase
    agg.free += link.netFreeBase
    invoicedByLine.set(link.order_line_id, agg)
    if (link.challan_id) {
      const ca = challanInvoicedByLine.get(link.order_line_id) ?? { paid: 0, free: 0 }
      ca.paid += link.netPaidBase
      ca.free += link.netFreeBase
      challanInvoicedByLine.set(link.order_line_id, ca)
    }
  }
  // Delivered: issued challans only (cancelled challans do not deliver).
  const challanLines = db
    .prepare(
      `SELECT dcl.order_line_id, SUM(dcl.paid_qty_base) AS paid, SUM(dcl.free_qty_base) AS free
       FROM delivery_challan_lines dcl JOIN delivery_challans dc ON dc.id = dcl.challan_id
       WHERE dc.order_id = ? AND dc.store_id = ? AND dc.status = 'issued' GROUP BY dcl.order_line_id`,
    )
    .all(orderId, storeId) as Array<{ order_line_id: string; paid: number; free: number }>
  const deliveredByLine = new Map(challanLines.map((r) => [r.order_line_id, { paid: Number(r.paid ?? 0), free: Number(r.free ?? 0) }]))
  // Reserved = order-level holds + active delivery pins (both keep stock out of saleable).
  const reservedRows = activeOrderReservations(db, storeId, orderId)
  const pins = activeDeliveryPinsForOrder(db, storeId, orderId)
  const reservedByProduct = new Map<string, number>()
  for (const r of [...reservedRows, ...pins]) reservedByProduct.set(r.product_id, (reservedByProduct.get(r.product_id) ?? 0) + Number(r.qty_base))

  const progressLines: OrderLineProgress[] = lines.map((line) => {
    const orderedPaidBase = Number(line.paid_qty_base)
    const orderedFreeBase = Number(line.free_qty_base)
    const invoiced = invoicedByLine.get(line.id) ?? { paid: 0, free: 0 }
    const challanInv = challanInvoicedByLine.get(line.id) ?? { paid: 0, free: 0 }
    const delivered = deliveredByLine.get(line.id) ?? { paid: 0, free: 0 }
    const reservedBase = reservedByProduct.get(line.product_id) ?? 0
    const remainingPaidBase = Math.max(0, orderedPaidBase - invoiced.paid)
    const remainingFreeBase = Math.max(0, orderedFreeBase - invoiced.free)
    const remainingTotalBase = remainingPaidBase + remainingFreeBase
    const deliveredTotalBase = delivered.paid + delivered.free
    const deliveredOpenPaidBase = Math.max(0, delivered.paid - challanInv.paid)
    const deliveredOpenFreeBase = Math.max(0, delivered.free - challanInv.free)
    const deliveredOpenTotalBase = deliveredOpenPaidBase + deliveredOpenFreeBase
    const undeliveredPaidBase = Math.max(0, remainingPaidBase - deliveredOpenPaidBase)
    const undeliveredFreeBase = Math.max(0, remainingFreeBase - deliveredOpenFreeBase)
    return {
      line,
      orderedPaidBase,
      orderedFreeBase,
      invoicedPaidBase: invoiced.paid,
      invoicedFreeBase: invoiced.free,
      challanInvoicedPaidBase: challanInv.paid,
      challanInvoicedFreeBase: challanInv.free,
      deliveredPaidBase: delivered.paid,
      deliveredFreeBase: delivered.free,
      deliveredOpenPaidBase,
      deliveredOpenFreeBase,
      deliveredOpenTotalBase,
      undeliveredPaidBase,
      undeliveredFreeBase,
      undeliveredTotalBase: undeliveredPaidBase + undeliveredFreeBase,
      reservedBase,
      remainingPaidBase,
      remainingFreeBase,
      remainingTotalBase,
      deliveredTotalBase,
      shortageBase: Math.max(0, remainingTotalBase - reservedBase),
      paidFactor: Number(line.unit_factor),
    }
  })
  const anyInvoiced = progressLines.some((p) => p.invoicedPaidBase > 0 || p.invoicedFreeBase > 0)
  const allInvoiced = progressLines.length > 0 && progressLines.every((p) => p.remainingTotalBase === 0)
  const deliveredOpenPaidBase = progressLines.reduce((s, p) => s + p.deliveredOpenPaidBase, 0)
  const deliveredOpenFreeBase = progressLines.reduce((s, p) => s + p.deliveredOpenFreeBase, 0)
  return { lines: progressLines, anyInvoiced, allInvoiced, deliveredOpenPaidBase, deliveredOpenFreeBase, deliveredOpenBase: deliveredOpenPaidBase + deliveredOpenFreeBase }
}

/** Reconcile a confirmed/partial/completed order's status from posted invoices + returns. */
function reconcileOrderStatus(ctx: ServiceContext, order: OrderRow, now: Date): OrderRow {
  if (!['confirmed', 'partially_fulfilled', 'completed'].includes(order.status)) return order
  const progress = computeProgress(ctx.db, ctx.actor.storeId, order.id)
  const next: SaleOrderStatus = progress.allInvoiced ? 'completed' : progress.anyInvoiced ? 'partially_fulfilled' : 'confirmed'
  if (next !== order.status) {
    ctx.db.prepare('UPDATE sale_orders SET status = ?, updated_at = ?, updated_by = ? WHERE id = ?').run(next, now.toISOString(), ctx.actor.userId, order.id)
    return { ...order, status: next, updated_at: now.toISOString(), updated_by: ctx.actor.userId }
  }
  return order
}

/** Release all active shared reservations owned by this order; returns released base quantity. */
function releaseOrderReservationsInternal(ctx: ServiceContext, order: OrderRow, now: Date, reason: string): { releasedBase: number; releasedIds: string[] } {
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const bd = businessDate(ctx)
  const active = activeOrderReservations(db, storeId, order.id)
  const releasedIds: string[] = []
  let releasedBase = 0
  for (const r of active) {
    moveStockState(db, {
      storeId,
      lotId: r.lot_id,
      productId: r.product_id,
      type: 'reservation_release',
      from: 'reserved',
      to: 'saleable',
      qtyBase: Number(r.qty_base),
      sourceType: 'sale_order',
      sourceId: order.id,
      reason,
      actorUserId: ctx.actor.userId,
      businessDate: bd,
      now,
    })
    db.prepare("UPDATE reservations SET status = 'released', released_at = ? WHERE id = ? AND status = 'active'").run(now.toISOString(), r.id)
    releasedIds.push(r.id)
    releasedBase += Number(r.qty_base)
  }
  return { releasedBase, releasedIds }
}

function expiresAtForOrder(order: OrderRow): string | null {
  if (!order.expires_on) return null
  return `${order.expires_on}T23:59:59.999Z`
}

/** Lazy expiry: confirmed/partial orders past `expires_on` release holds and close as expired. */
function expireDueOrders(ctx: ServiceContext, now: Date): void {
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const today = businessDate(ctx)
  const due = db
    .prepare("SELECT * FROM sale_orders WHERE store_id = ? AND status IN ('confirmed','partially_fulfilled') AND expires_on IS NOT NULL AND expires_on < ?")
    .all(storeId, today) as unknown as OrderRow[]
  for (const order of due) {
    // Delivered-not-invoiced goods are protected: never auto-expire/release an order while an
    // issued challan still has delivered quantity to invoice. It stays confirmed/partial and the
    // order view exposes expiryDeferred; invoice from the challan or cancel the uninvoiced challan.
    if (computeProgress(db, storeId, order.id).deliveredOpenBase > 0) continue
    const released = releaseOrderReservationsInternal(ctx, order, now, `Sale order ${order.order_no} expired`)
    db.prepare("UPDATE sale_orders SET status = 'expired', cancelled_at = ?, cancelled_by = ?, cancel_reason = ?, updated_at = ?, updated_by = ? WHERE id = ?").run(
      now.toISOString(),
      ctx.actor.userId,
      `Expired on ${today} (expiry ${order.expires_on})`,
      now.toISOString(),
      ctx.actor.userId,
      order.id,
    )
    writeAudit(db, {
      storeId,
      actorUserId: ctx.actor.userId,
      action: 'sale_order.expired',
      entityType: 'sale_order',
      entityId: order.id,
      before: { status: order.status },
      after: { status: 'expired', expiresOn: order.expires_on, releasedReservations: released.releasedIds.length, releasedBase: released.releasedBase },
      now,
    })
  }
}

// ──────────────────────────────── Order views ────────────────────────────────────────────────

function mapOrderSummary(db: Db, order: OrderRow): Record<string, unknown> {
  const customer = fromJson<Record<string, unknown>>(order.customer_snapshot_json, {})
  const progress = computeProgress(db, order.store_id, order.id)
  const remainingBase = progress.lines.reduce((s, p) => s + p.remainingTotalBase, 0)
  const reservedBase = progress.lines.reduce((s, p) => s + Math.min(p.reservedBase, p.remainingTotalBase), 0)
  return {
    id: order.id,
    orderNo: order.order_no,
    status: order.status,
    customerId: order.customer_id,
    customerName: String(customer.name ?? ''),
    customerCategory: (customer.customerCategory as string | null) ?? null,
    source: order.source,
    sourceReference: order.source_reference,
    requestedDate: order.requested_date,
    expiresOn: order.expires_on,
    reference: order.reference,
    deliveryType: order.delivery_type,
    totalPaise: Number(order.total_paise),
    outstandingBase: remainingBase,
    reservedBase,
    shortageBase: Math.max(0, remainingBase - reservedBase),
    deliveredOpenBase: progress.deliveredOpenBase,
    anyInvoiced: progress.anyInvoiced,
    createdAt: order.created_at,
    updatedAt: order.updated_at,
  }
}

export function getSaleOrder(ctx: ServiceContext, orderId: string): Record<string, unknown> {
  assertPermission(ctx, 'catalog.read')
  return withImmediate(ctx.db, () => {
    const now = ctx.now()
    expireStaleReservations(ctx, { now })
    expireDueOrders(ctx, now)
    let order = loadOrder(ctx.db, ctx.actor.storeId, orderId)
    order = reconcileOrderStatus(ctx, order, now)
    return buildOrderView(ctx, order)
  })
}

function buildOrderView(ctx: ServiceContext, order: OrderRow): Record<string, unknown> {
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const customer = fromJson<Record<string, unknown>>(order.customer_snapshot_json, {})
  const progress = computeProgress(db, storeId, order.id)
  const links = db
    .prepare(
      `SELECT sol.id, sol.order_line_id, sol.sale_id, sol.sale_line_id, sol.challan_id, sol.qty_units, sol.free_qty_units, sol.paid_qty_base, sol.free_qty_base, sol.qty_base, sol.created_at,
              s.invoice_no, s.status AS sale_status, s.business_date, s.total_paise, s.sold_at, s.customer_id,
              dc.challan_no
       FROM sale_order_sale_lines sol JOIN sales s ON s.id = sol.sale_id AND s.store_id = sol.store_id
       LEFT JOIN delivery_challans dc ON dc.id = sol.challan_id AND dc.store_id = sol.store_id
       WHERE sol.order_id = ? AND sol.store_id = ? ORDER BY sol.created_at ASC, sol.rowid ASC`,
    )
    .all(order.id, storeId) as Array<Record<string, any>>
  const invoiceMap = new Map<string, Record<string, any>>()
  for (const link of links) {
    const inv = invoiceMap.get(link.sale_id) ?? {
      id: link.sale_id,
      saleId: link.sale_id,
      invoiceNo: link.invoice_no,
      status: link.sale_status,
      businessDate: link.business_date,
      soldAt: link.sold_at,
      totalPaise: Number(link.total_paise),
      challanId: link.challan_id ?? null,
      challanNo: link.challan_no ?? null,
      links: [] as Array<Record<string, unknown>>,
    }
    inv.links.push({
      orderLineId: link.order_line_id,
      saleLineId: link.sale_line_id,
      qtyUnits: Number(link.qty_units),
      freeQtyUnits: Number(link.free_qty_units),
      paidQtyBase: Number(link.paid_qty_base),
      freeQtyBase: Number(link.free_qty_base),
      qtyBase: Number(link.qty_base),
    })
    invoiceMap.set(link.sale_id, inv)
  }
  const invoices = [...invoiceMap.values()]
  const challanRows = db.prepare('SELECT * FROM delivery_challans WHERE order_id = ? AND store_id = ? ORDER BY issued_at ASC, rowid ASC').all(order.id, storeId) as unknown as ChallanRow[]
  const challans = challanRows.map((c) => {
    const cs = summaryForChallan(ctx, c)
    return {
      id: c.id,
      challanNo: c.challan_no,
      status: c.status,
      businessDate: c.business_date,
      issuedAt: c.issued_at,
      deliveryType: c.delivery_type,
      totalQtyBase: cs.totalQtyBase,
      paidQtyBase: cs.paidQtyBase,
      freeQtyBase: cs.freeQtyBase,
      invoicedQtyBase: cs.invoicedQtyBase,
      cancelReason: c.cancel_reason,
    }
  })
  const activeRes = activeOrderReservations(db, storeId, order.id)
  const pinRes = activeDeliveryPinsForOrder(db, storeId, order.id)
  const reservations = [
    ...activeRes.map((r) => ({ ...r, source: 'sale_order' as const, challanId: null as string | null })),
    ...pinRes.map((r) => ({ ...r, source: 'delivery_challan' as const, challanId: r.challan_id })),
  ].map((r) => {
    const lot = db.prepare('SELECT batch_no, expiry_date FROM lots WHERE id = ?').get(r.lot_id) as { batch_no: string; expiry_date: string } | undefined
    return {
      id: r.id,
      lotId: r.lot_id,
      productId: r.product_id,
      source: r.source,
      challanId: r.challanId,
      batchNo: lot?.batch_no ?? null,
      expiryDate: lot?.expiry_date ?? null,
      qtyBase: Number(r.qty_base),
      expiresAt: r.expires_at,
      createdAt: r.created_at,
    }
  })
  const productName = new Map(progress.lines.map((p) => [p.line.product_id, String((fromJson<Record<string, any>>(p.line.product_snapshot_json, {}) as Record<string, any>).name ?? '')]))
  const lines = progress.lines.map((p) => {
    const l = p.line
    return {
      id: l.id,
      lineNo: l.line_no,
      productId: l.product_id,
      product: fromJson<Record<string, unknown>>(l.product_snapshot_json, {}),
      unitCode: l.unit_code,
      unitFactor: l.unit_factor,
      orderedPaidUnits: Number(l.qty_units),
      orderedFreeUnits: Number(l.free_qty_units),
      orderedPaidBase: p.orderedPaidBase,
      orderedFreeBase: p.orderedFreeBase,
      orderedTotalBase: p.orderedPaidBase + p.orderedFreeBase,
      invoicedPaidBase: p.invoicedPaidBase,
      invoicedFreeBase: p.invoicedFreeBase,
      invoicedTotalBase: p.invoicedPaidBase + p.invoicedFreeBase,
      deliveredPaidBase: p.deliveredPaidBase,
      deliveredFreeBase: p.deliveredFreeBase,
      deliveredTotalBase: p.deliveredTotalBase,
      challanInvoicedPaidBase: p.challanInvoicedPaidBase,
      challanInvoicedFreeBase: p.challanInvoicedFreeBase,
      deliveredOpenPaidBase: p.deliveredOpenPaidBase,
      deliveredOpenFreeBase: p.deliveredOpenFreeBase,
      deliveredOpenTotalBase: p.deliveredOpenTotalBase,
      undeliveredPaidBase: p.undeliveredPaidBase,
      undeliveredFreeBase: p.undeliveredFreeBase,
      undeliveredTotalBase: p.undeliveredTotalBase,
      undeliveredPaidUnits: p.undeliveredPaidBase / p.paidFactor,
      undeliveredFreeUnits: p.undeliveredFreeBase / p.paidFactor,
      reservedBase: p.reservedBase,
      remainingPaidBase: p.remainingPaidBase,
      remainingFreeBase: p.remainingFreeBase,
      remainingPaidUnits: p.remainingPaidBase / p.paidFactor,
      remainingFreeUnits: p.remainingFreeBase / p.paidFactor,
      remainingTotalBase: p.remainingTotalBase,
      remainingTotalUnits: p.remainingTotalBase / p.paidFactor,
      shortageBase: p.shortageBase,
      unitPricePaise: Number(l.unit_price_paise),
      unitMrpPaise: Number(l.unit_mrp_paise),
      priceBasis: l.price_basis,
      priceRuleId: l.price_rule_id,
      priceRuleCode: l.price_rule_code,
      priceRuleName: l.price_rule_name,
      priceRuleRatePaise: l.price_rule_rate_paise,
      priceRuleRateUnit: l.price_rule_rate_unit,
      priceRuleDiscountBp: l.price_rule_discount_bp,
      tradeSchemeId: l.trade_scheme_id,
      tradeSchemeCode: l.trade_scheme_code,
      tradeSchemeName: l.trade_scheme_name,
      schemeGstPolicy: l.scheme_gst_policy,
      overrideReason: l.override_reason,
      grossPaise: Number(l.gross_paise),
      discountPaise: Number(l.discount_paise),
      taxablePaise: Number(l.taxable_paise),
      taxRateBp: Number(l.tax_rate_bp),
      taxInclusive: Boolean(l.tax_inclusive),
      cgstPaise: Number(l.cgst_paise),
      sgstPaise: Number(l.sgst_paise),
      igstPaise: Number(l.igst_paise),
      lineTotalPaise: Number(l.line_total_paise),
      notes: l.notes,
    }
  })
  const auditEvents = db
    .prepare("SELECT id, action, actor_user_id, reason, after_json, created_at FROM audit_events WHERE store_id = ? AND entity_type = 'sale_order' AND entity_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 60")
    .all(storeId, order.id) as Array<Record<string, any>>
  const outstanding = {
    paidBase: progress.lines.reduce((s, p) => s + p.remainingPaidBase, 0),
    freeBase: progress.lines.reduce((s, p) => s + p.remainingFreeBase, 0),
    totalBase: progress.lines.reduce((s, p) => s + p.remainingTotalBase, 0),
    reservedBase: progress.lines.reduce((s, p) => s + Math.min(p.reservedBase, p.remainingTotalBase), 0),
    deliveredNotInvoicedBase: progress.deliveredOpenBase,
    deliveredOpenPaidBase: progress.deliveredOpenPaidBase,
    deliveredOpenFreeBase: progress.deliveredOpenFreeBase,
    undeliveredBase: progress.lines.reduce((s, p) => s + p.undeliveredTotalBase, 0),
    shortageBase: progress.lines.reduce((s, p) => s + p.shortageBase, 0),
  }
  return {
    order: {
      id: order.id,
      orderNo: order.order_no,
      status: order.status,
      customerId: order.customer_id,
      customer,
      source: order.source,
      sourceReference: order.source_reference,
      requestedDate: order.requested_date,
      expiresOn: order.expires_on,
      reference: order.reference,
      deliveryType: order.delivery_type,
      deliveryNote: order.delivery_note,
      notes: order.notes,
      saleMode: order.sale_mode,
      wholesalePolicy: order.wholesale_policy,
      wholesalePolicyReference: order.wholesale_policy_reference,
      grossPaise: Number(order.gross_paise),
      discountPaise: Number(order.discount_paise),
      taxablePaise: Number(order.taxable_paise),
      cgstPaise: Number(order.cgst_paise),
      sgstPaise: Number(order.sgst_paise),
      igstPaise: Number(order.igst_paise),
      roundoffPaise: Number(order.roundoff_paise),
      totalPaise: Number(order.total_paise),
      quotedAt: order.quoted_at,
      confirmedAt: order.confirmed_at,
      confirmedBy: order.confirmed_by,
      cancelledAt: order.cancelled_at,
      cancelledBy: order.cancelled_by,
      cancelReason: order.cancel_reason,
      createdBy: order.created_by,
      createdAt: order.created_at,
      updatedAt: order.updated_at,
    },
    expiryDeferred: Boolean(order.expires_on && order.expires_on < businessDate(ctx) && progress.deliveredOpenBase > 0),
    lines,
    invoices,
    challans,
    reservations,
    outstanding,
    invoiceCount: invoices.filter((i) => i.status === 'posted').length,
    challanCount: challans.filter((c) => c.status === 'issued').length,
    auditEvents: auditEvents.map((e) => ({
      id: e.id,
      action: e.action,
      actorUserId: e.actor_user_id,
      reason: e.reason,
      after: fromJson<Record<string, unknown>>(e.after_json, {}),
      createdAt: e.created_at,
    })),
    productNames: Object.fromEntries(productName),
  }
}

// ──────────────────────────────── Create / edit / lifecycle ─────────────────────────────────

function orderPayloadForAudit(order: OrderRow): Record<string, unknown> {
  return {
    orderNo: order.order_no,
    status: order.status,
    customerId: order.customer_id,
    requestedDate: order.requested_date,
    totalPaise: Number(order.total_paise),
    reference: order.reference,
  }
}

export function createSaleOrder(ctx: ServiceContext, input: SaleOrderCreateInput): Record<string, unknown> {
  assertManage(ctx)
  const { idempotencyKey, ...payload } = input
  return withIdempotentOperation(
    ctx.db,
    { storeId: ctx.actor.storeId, key: idempotencyKey, operationType: 'sale_order.create', payload: { order: payload }, now: ctx.now() },
    () => {
      const db = ctx.db
      const storeId = ctx.actor.storeId
      const now = ctx.now()
      const nowIso = now.toISOString()
      const today = businessDate(ctx)
      const requestedDate = payload.requestedDate && isIsoDate(payload.requestedDate) ? payload.requestedDate : today
      if (payload.requestedDate && !isIsoDate(payload.requestedDate)) throw badRequest('INVALID_DATE', 'requestedDate must be an ISO date (YYYY-MM-DD)')
      const expiresOn = payload.expiresOn ? payload.expiresOn : null
      if (expiresOn && !isIsoDate(expiresOn)) throw badRequest('INVALID_DATE', 'expiresOn must be an ISO date (YYYY-MM-DD)')
      if (expiresOn && expiresOn < requestedDate) throw badRequest('INVALID_EXPIRY', 'expiresOn cannot be before requestedDate', { requestedDate, expiresOn })
      const customer = getCustomerRow(db, storeId, payload.customerId)
      // Duplicate products would make lot reservation/fulfilment attribution ambiguous for this pilot slice.
      const seenProducts = new Set<string>()
      for (const item of payload.items) {
        if (seenProducts.has(item.productId)) throw badRequest('DUPLICATE_ORDER_PRODUCT', 'Each product may appear only once on a sale order; combine quantities on one line', { productId: item.productId })
        seenProducts.add(item.productId)
      }
      const quote = quoteOrder(ctx, payload.customerId, payload.items)
      const totals = totalsFromQuote(quote)
      const orderId = newId()
      const orderNo = nextDocNo(db, storeId, 'sale_orders', 'order_no', 'B2B')
      const snapshot = {
        quotedAt: nowIso,
        businessDate: today,
        customerId: customer.id,
        source: payload.source ?? 'counter',
        items: payload.items,
        policy: quote.wholesale!.policy,
        totals: quote.totals,
        lines: quote.wholesale!.lines,
        pricingLines: quote.lines,
      }
      db.prepare(
        `INSERT INTO sale_orders(id, store_id, order_no, customer_id, customer_snapshot_json, status, source, source_reference, requested_date, expires_on, reference, delivery_type, delivery_note, notes, sale_mode, wholesale_policy, wholesale_policy_reference, pricing_snapshot_json, gross_paise, discount_paise, taxable_paise, cgst_paise, sgst_paise, igst_paise, roundoff_paise, total_paise, quoted_at, created_by, created_at, updated_by, updated_at)
         VALUES (?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, 'wholesale', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        orderId, storeId, orderNo, payload.customerId, toJson(parseCustomerSnapshot(customer)), payload.source ?? 'counter', cleanText(payload.sourceReference, 120),
        requestedDate, expiresOn, cleanText(payload.reference, 120), payload.deliveryType ?? 'delivery', cleanText(payload.deliveryNote, 500), cleanText(payload.notes, 1000),
        quote.wholesale!.policy.schemeGstPolicy, quote.wholesale!.policy.policyReference, toJson(snapshot), totals.gross, totals.discount, totals.taxable, totals.cgst, totals.sgst, totals.igst, totals.roundoff, totals.total,
        nowIso, ctx.actor.userId, nowIso, ctx.actor.userId, nowIso,
      )
      const rows = buildOrderLinesFromQuote(db, storeId, orderId, nowIso, payload.items, quote)
      insertOrderLines(db, rows)
      const order = loadOrder(db, storeId, orderId)
      writeAudit(db, {
        storeId, actorUserId: ctx.actor.userId, action: 'sale_order.created', entityType: 'sale_order', entityId: orderId,
        after: { ...orderPayloadForAudit(order), lines: rows.map((r) => ({ productId: r.product_id, unitCode: r.unit_code, qtyUnits: r.qty_units, freeQtyUnits: r.free_qty_units, unitPricePaise: r.unit_price_paise, priceBasis: r.price_basis, rule: r.price_rule_code, scheme: r.trade_scheme_code })), source: order.source },
        now,
      })
      return buildOrderView(ctx, order)
    },
  )
}

export function updateSaleOrder(ctx: ServiceContext, orderId: string, input: SaleOrderUpdateInput): Record<string, unknown> {
  assertManage(ctx)
  return withImmediate(ctx.db, () => {
    const db = ctx.db
    const storeId = ctx.actor.storeId
    const now = ctx.now()
    const nowIso = now.toISOString()
    let order = loadOrder(db, storeId, orderId)
    if (!['draft', 'on_hold'].includes(order.status)) {
      throw conflict('ORDER_LOCKED', 'Only draft or on-hold orders can be edited; confirmed/partially fulfilled orders use reprice or cancel', { orderId, status: order.status })
    }
    const existing = loadOrderLines(db, orderId)
    const customerId = input.customerId ?? order.customer_id
    const requestedDate = input.requestedDate === undefined ? order.requested_date : input.requestedDate === null || input.requestedDate === '' ? businessDate(ctx) : input.requestedDate
    const expiresOn = input.expiresOn === undefined ? order.expires_on : input.expiresOn ? input.expiresOn : null
    if (!isIsoDate(requestedDate)) throw badRequest('INVALID_DATE', 'requestedDate must be an ISO date (YYYY-MM-DD)')
    if (expiresOn && !isIsoDate(expiresOn)) throw badRequest('INVALID_DATE', 'expiresOn must be an ISO date (YYYY-MM-DD)')
    if (expiresOn && expiresOn < requestedDate) throw badRequest('INVALID_EXPIRY', 'expiresOn cannot be before requestedDate', { requestedDate, expiresOn })
    const items: SaleOrderItemInput[] = input.items ?? itemsFromLines(existing)
    const seen = new Set<string>()
    for (const item of items) {
      if (seen.has(item.productId)) throw badRequest('DUPLICATE_ORDER_PRODUCT', 'Each product may appear only once on a sale order', { productId: item.productId })
      seen.add(item.productId)
    }
    const customer = getCustomerRow(db, storeId, customerId)
    const quote = quoteOrder(ctx, customerId, items)
    const totals = totalsFromQuote(quote)
    db.prepare('DELETE FROM sale_order_lines WHERE order_id = ?').run(orderId)
    const rows = buildOrderLinesFromQuote(db, storeId, orderId, nowIso, items, quote)
    insertOrderLines(db, rows)
    const snapshot = { quotedAt: nowIso, businessDate: businessDate(ctx), customerId, source: input.source ?? order.source, items, policy: quote.wholesale!.policy, totals: quote.totals, lines: quote.wholesale!.lines, pricingLines: quote.lines }
    db.prepare(
      `UPDATE sale_orders SET customer_id = ?, customer_snapshot_json = ?, source = ?, source_reference = ?, requested_date = ?, expires_on = ?, reference = ?, delivery_type = ?, delivery_note = ?, notes = ?, wholesale_policy = ?, wholesale_policy_reference = ?, pricing_snapshot_json = ?, gross_paise = ?, discount_paise = ?, taxable_paise = ?, cgst_paise = ?, sgst_paise = ?, igst_paise = ?, roundoff_paise = ?, total_paise = ?, quoted_at = ?, updated_by = ?, updated_at = ? WHERE id = ? AND store_id = ?`,
    ).run(
      customerId, toJson(parseCustomerSnapshot(customer)),
      input.source ?? order.source, input.sourceReference === undefined ? order.source_reference : cleanText(input.sourceReference, 120),
      requestedDate, expiresOn, input.reference === undefined ? order.reference : cleanText(input.reference, 120),
      input.deliveryType ?? order.delivery_type, input.deliveryNote === undefined ? order.delivery_note : cleanText(input.deliveryNote, 500),
      input.notes === undefined ? order.notes : cleanText(input.notes, 1000),
      quote.wholesale!.policy.schemeGstPolicy, quote.wholesale!.policy.policyReference, toJson(snapshot),
      totals.gross, totals.discount, totals.taxable, totals.cgst, totals.sgst, totals.igst, totals.roundoff, totals.total, nowIso, ctx.actor.userId, nowIso, orderId, storeId,
    )
    order = loadOrder(db, storeId, orderId)
    writeAudit(db, { storeId, actorUserId: ctx.actor.userId, action: 'sale_order.updated', entityType: 'sale_order', entityId: orderId, before: orderPayloadForAudit(order), after: { ...orderPayloadForAudit(order), lineCount: rows.length }, now })
    return buildOrderView(ctx, order)
  })
}

export function holdSaleOrder(ctx: ServiceContext, orderId: string): Record<string, unknown> {
  assertManage(ctx)
  return withImmediate(ctx.db, () => {
    const db = ctx.db
    const now = ctx.now()
    const order = loadOrder(db, ctx.actor.storeId, orderId)
    if (order.status === 'on_hold') return buildOrderView(ctx, order)
    if (order.status !== 'draft') throw conflict('ORDER_LOCKED', 'Only a draft order can be put on hold', { orderId, status: order.status })
    db.prepare("UPDATE sale_orders SET status = 'on_hold', updated_by = ?, updated_at = ? WHERE id = ?").run(ctx.actor.userId, now.toISOString(), orderId)
    writeAudit(db, { storeId: ctx.actor.storeId, actorUserId: ctx.actor.userId, action: 'sale_order.held', entityType: 'sale_order', entityId: orderId, before: { status: 'draft' }, after: { status: 'on_hold' }, now })
    return buildOrderView(ctx, loadOrder(db, ctx.actor.storeId, orderId))
  })
}

export function resumeSaleOrder(ctx: ServiceContext, orderId: string): Record<string, unknown> {
  assertManage(ctx)
  return withImmediate(ctx.db, () => {
    const db = ctx.db
    const now = ctx.now()
    const order = loadOrder(db, ctx.actor.storeId, orderId)
    if (order.status === 'draft') return buildOrderView(ctx, order)
    if (order.status !== 'on_hold') throw conflict('ORDER_LOCKED', 'Only an on-hold order can be resumed', { orderId, status: order.status })
    db.prepare("UPDATE sale_orders SET status = 'draft', updated_by = ?, updated_at = ? WHERE id = ?").run(ctx.actor.userId, now.toISOString(), orderId)
    writeAudit(db, { storeId: ctx.actor.storeId, actorUserId: ctx.actor.userId, action: 'sale_order.resumed', entityType: 'sale_order', entityId: orderId, before: { status: 'on_hold' }, after: { status: 'draft' }, now })
    return buildOrderView(ctx, loadOrder(db, ctx.actor.storeId, orderId))
  })
}

/** Re-quote and snapshot the order's current STK-01 pricing (confirm / explicit reprice). */
function applyQuoteToOrder(ctx: ServiceContext, order: OrderRow, now: Date, mode: 'confirm' | 'reprice'): { order: OrderRow; before: Record<string, unknown>; after: Record<string, unknown> } {
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const nowIso = now.toISOString()
  const lines = loadOrderLines(db, order.id)
  const items = itemsFromLines(lines)
  const quote = quoteOrder(ctx, order.customer_id, items)
  const totals = totalsFromQuote(quote)
  const confirmedState = !['draft', 'on_hold'].includes(order.status)
  if (confirmedState) {
    const qPolicy = quote.wholesale!.policy
    if ((order.wholesale_policy ?? null) !== (qPolicy.schemeGstPolicy ?? null) || (order.wholesale_policy_reference ?? null) !== (qPolicy.policyReference ?? null)) {
      throw conflict('ORDER_POLICY_CHANGED_REQUIRES_NEW_ORDER', 'The scheme GST policy or its reference changed after confirmation. A confirmed order’s policy identity is immutable (including for reprice): cancel the remaining unfulfilled quantity and create a new order (or invoice the remaining quantity at the current policy is not allowed).', {
        orderId: order.id, snapshotPolicy: order.wholesale_policy ?? null, snapshotReference: order.wholesale_policy_reference ?? null, currentPolicy: qPolicy.schemeGstPolicy ?? null, currentReference: qPolicy.policyReference ?? null,
      })
    }
  }
  // Confirm/reprice updates the existing line rows in place (stable ids; links/actions that refer to
  // order line ids remain valid). Draft edits go through updateSaleOrder, which may replace lines.
  // For confirmed/partial orders the DB trigger allows only pricing snapshot columns to change.
  const rows = buildOrderLinesFromQuote(db, storeId, order.id, nowIso, items, quote)
  const existingByProduct = new Map(lines.map((l) => [l.product_id, l]))
  const upd = db.prepare(
    `UPDATE sale_order_lines SET product_snapshot_json = @product_snapshot_json, unit_price_paise = @unit_price_paise, unit_mrp_paise = @unit_mrp_paise,
       price_basis = @price_basis, price_rule_id = @price_rule_id, price_rule_code = @price_rule_code, price_rule_name = @price_rule_name,
       price_rule_rate_paise = @price_rule_rate_paise, price_rule_rate_unit = @price_rule_rate_unit, price_rule_discount_bp = @price_rule_discount_bp,
       trade_scheme_id = @trade_scheme_id, trade_scheme_code = @trade_scheme_code, trade_scheme_name = @trade_scheme_name, scheme_gst_policy = @scheme_gst_policy,
       override_reason = @override_reason, gross_paise = @gross_paise, discount_paise = @discount_paise, taxable_paise = @taxable_paise,
       tax_rate_bp = @tax_rate_bp, tax_inclusive = @tax_inclusive, cgst_paise = @cgst_paise, sgst_paise = @sgst_paise, igst_paise = @igst_paise,
       line_total_paise = @line_total_paise, notes = @notes, updated_at = @updated_at
     WHERE id = @id AND order_id = @order_id`,
  )
  const mapped: Array<Record<string, unknown>> = []
  for (const row of rows) {
    const existing = existingByProduct.get(String(row.product_id))
    if (!existing) throw conflict('ORDER_REPRICE_LINE_MISMATCH', 'Reprice must keep the same order lines and quantities', { orderId: order.id })
    const updateParams: Record<string, unknown> = { id: existing.id, order_id: order.id }
    for (const key of ['product_snapshot_json', 'unit_price_paise', 'unit_mrp_paise', 'price_basis', 'price_rule_id', 'price_rule_code', 'price_rule_name', 'price_rule_rate_paise', 'price_rule_rate_unit', 'price_rule_discount_bp', 'trade_scheme_id', 'trade_scheme_code', 'trade_scheme_name', 'scheme_gst_policy', 'override_reason', 'gross_paise', 'discount_paise', 'taxable_paise', 'tax_rate_bp', 'tax_inclusive', 'cgst_paise', 'sgst_paise', 'igst_paise', 'line_total_paise', 'notes', 'updated_at']) {
      updateParams[key] = row[key] ?? null
    }
    if (confirmedState) updateParams.product_snapshot_json = existing.product_snapshot_json
    upd.run(updateParams as never)
    mapped.push({ ...row, id: existing.id, created_at: existing.created_at })
  }
  if (mapped.length !== lines.length) throw conflict('ORDER_REPRICE_LINE_MISMATCH', 'Reprice must keep the same order lines and quantities', { orderId: order.id })
  const snapshot = { quotedAt: nowIso, businessDate: businessDate(ctx), customerId: order.customer_id, source: order.source, items, policy: quote.wholesale!.policy, totals: quote.totals, lines: quote.wholesale!.lines, pricingLines: quote.lines }
  const before = { status: order.status, totalPaise: Number(order.total_paise), quote: { lines: lines.map((l) => ({ lineId: l.id, unitPricePaise: Number(l.unit_price_paise), priceBasis: l.price_basis, rule: l.price_rule_code, scheme: l.trade_scheme_code, discountBp: l.price_rule_discount_bp })), totals: { totalPaise: Number(order.total_paise) } } }
  if (confirmedState) {
    // Policy identity is immutable after confirmation (guard + ORDER_POLICY_CHANGED_REQUIRES_NEW_ORDER);
    // a recorded reprice updates only pricing/totals/timestamps.
    db.prepare(
      `UPDATE sale_orders SET pricing_snapshot_json = ?, gross_paise = ?, discount_paise = ?, taxable_paise = ?, cgst_paise = ?, sgst_paise = ?, igst_paise = ?, roundoff_paise = ?, total_paise = ?, quoted_at = ?, updated_by = ?, updated_at = ? WHERE id = ? AND store_id = ?`,
    ).run(toJson(snapshot), totals.gross, totals.discount, totals.taxable, totals.cgst, totals.sgst, totals.igst, totals.roundoff, totals.total, nowIso, ctx.actor.userId, nowIso, order.id, storeId)
  } else {
    db.prepare(
      `UPDATE sale_orders SET pricing_snapshot_json = ?, wholesale_policy = ?, wholesale_policy_reference = ?, gross_paise = ?, discount_paise = ?, taxable_paise = ?, cgst_paise = ?, sgst_paise = ?, igst_paise = ?, roundoff_paise = ?, total_paise = ?, quoted_at = ?, updated_by = ?, updated_at = ? WHERE id = ? AND store_id = ?`,
    ).run(
      toJson(snapshot), quote.wholesale!.policy.schemeGstPolicy, quote.wholesale!.policy.policyReference,
      totals.gross, totals.discount, totals.taxable, totals.cgst, totals.sgst, totals.igst, totals.roundoff, totals.total, nowIso, ctx.actor.userId, nowIso, order.id, storeId,
    )
  }
  const after = { status: mode === 'confirm' ? 'confirmed' : order.status, totalPaise: totals.total, quote: { lines: rows.map((l) => ({ lineId: l.id, unitPricePaise: l.unit_price_paise, priceBasis: l.price_basis, rule: l.price_rule_code, scheme: l.trade_scheme_code, discountBp: l.price_rule_discount_bp })), totals: { totalPaise: totals.total } } }
  return { order: loadOrder(db, storeId, order.id), before, after }
}

export function confirmSaleOrder(ctx: ServiceContext, orderId: string): Record<string, unknown> {
  assertManage(ctx)
  return withImmediate(ctx.db, () => {
    const db = ctx.db
    const now = ctx.now()
    let order = loadOrder(db, ctx.actor.storeId, orderId)
    if (['confirmed', 'partially_fulfilled', 'completed'].includes(order.status)) {
      order = reconcileOrderStatus(ctx, order, now)
      return buildOrderView(ctx, order)
    }
    if (order.status === 'cancelled') throw conflict('ORDER_CANCELLED', 'A cancelled order cannot be confirmed', { orderId })
    if (order.status === 'expired') throw conflict('ORDER_EXPIRED', 'An expired order cannot be confirmed; create a new order', { orderId })
    const applied = applyQuoteToOrder(ctx, order, now, 'confirm')
    db.prepare("UPDATE sale_orders SET status = 'confirmed', confirmed_at = ?, confirmed_by = ?, updated_by = ?, updated_at = ? WHERE id = ? AND store_id = ?").run(now.toISOString(), ctx.actor.userId, ctx.actor.userId, now.toISOString(), orderId, ctx.actor.storeId)
    writeAudit(db, { storeId: ctx.actor.storeId, actorUserId: ctx.actor.userId, action: 'sale_order.confirmed', entityType: 'sale_order', entityId: orderId, before: applied.before, after: applied.after, now })
    return buildOrderView(ctx, loadOrder(db, ctx.actor.storeId, orderId))
  })
}

export function repriceSaleOrder(ctx: ServiceContext, orderId: string): Record<string, unknown> {
  assertManage(ctx)
  return withImmediate(ctx.db, () => {
    const db = ctx.db
    const now = ctx.now()
    const order = loadOrder(db, ctx.actor.storeId, orderId)
    if (!['confirmed', 'partially_fulfilled'].includes(order.status)) throw conflict('ORDER_NOT_REPRICEABLE', 'Only a confirmed or partially fulfilled order can be repriced', { orderId, status: order.status })
    const progress = computeProgress(db, ctx.actor.storeId, orderId)
    if (progress.anyInvoiced) throw conflict('ORDER_REPRICE_AFTER_INVOICE', 'An order with posted invoices cannot be repriced; cancel remaining and create a new order or adjust through invoice/return', { orderId })
    const applied = applyQuoteToOrder(ctx, order, now, 'reprice')
    writeAudit(db, { storeId: ctx.actor.storeId, actorUserId: ctx.actor.userId, action: 'sale_order.repriced', entityType: 'sale_order', entityId: orderId, before: applied.before, after: applied.after, now })
    return buildOrderView(ctx, loadOrder(db, ctx.actor.storeId, orderId))
  })
}

export function cancelSaleOrder(ctx: ServiceContext, orderId: string, input: { reason: string }): Record<string, unknown> {
  assertManage(ctx)
  return withImmediate(ctx.db, () => {
    const db = ctx.db
    const now = ctx.now()
    const order = loadOrder(db, ctx.actor.storeId, orderId)
    if (order.status === 'cancelled') return buildOrderView(ctx, order)
    if (order.status === 'expired') throw conflict('ORDER_EXPIRED', 'This order has already expired', { orderId })
    if (order.status === 'completed') throw conflict('ORDER_COMPLETED', 'A completed order cannot be cancelled; reverse the invoice through the existing void/return path', { orderId })
    const progress = computeProgress(db, ctx.actor.storeId, orderId)
    if (progress.deliveredOpenBase > 0) {
      throw conflict('ORDER_HAS_OPEN_CHALLANS', 'This order has delivered quantity on an issued delivery challan that is not yet invoiced; invoice from the challan or cancel the uninvoiced challan before cancelling the order', {
        orderId, deliveredOpenBase: progress.deliveredOpenBase, deliveredOpenPaidBase: progress.deliveredOpenPaidBase, deliveredOpenFreeBase: progress.deliveredOpenFreeBase,
      })
    }
    const released = releaseOrderReservationsInternal(ctx, order, now, `Sale order ${order.order_no} cancelled`)
    db.prepare("UPDATE sale_orders SET status = 'cancelled', cancelled_at = ?, cancelled_by = ?, cancel_reason = ?, updated_by = ?, updated_at = ? WHERE id = ? AND store_id = ?").run(
      now.toISOString(), ctx.actor.userId, cleanText(input.reason, 400) ?? 'Cancelled', ctx.actor.userId, now.toISOString(), orderId, ctx.actor.storeId,
    )
    writeAudit(db, {
      storeId: ctx.actor.storeId, actorUserId: ctx.actor.userId, action: 'sale_order.cancelled', entityType: 'sale_order', entityId: orderId,
      reason: input.reason, before: { status: order.status, outstandingBase: progress.lines.reduce((s, p) => s + p.remainingTotalBase, 0) },
      after: { status: 'cancelled', releasedReservations: released.releasedIds.length, releasedBase: released.releasedBase, invoicedBase: progress.lines.reduce((s, p) => s + p.invoicedPaidBase + p.invoicedFreeBase, 0), challenged: 'issued challans remain as delivery history' },
      now,
    })
    return buildOrderView(ctx, loadOrder(db, ctx.actor.storeId, orderId))
  })
}

// ──────────────────────────────── Reserve / release ──────────────────────────────────────────

/** Allocate + reserve `desiredBase` FEFO for one order line; caller already released that line's holds. */
function reserveOrderLineFefo(ctx: ServiceContext, order: OrderRow, line: OrderLineRow, desiredBase: number, now: Date, bd: string): { allocations: ReservationAllocation[]; reservedBase: number; availableBase: number } {
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const lots = listEligibleLots(db, storeId, line.product_id, bd)
  const available = lots.reduce((s, lot) => s + lot.saleable, 0)
  const takeDesired = Math.min(desiredBase, available)
  let remaining = takeDesired
  const allocations: ReservationAllocation[] = []
  for (const lot of lots) {
    if (remaining <= 0) break
    const take = Math.min(remaining, lot.saleable)
    if (take <= 0) continue
    const reservationId = newId()
    moveStockState(db, {
      storeId, lotId: lot.id, productId: line.product_id, type: 'reservation', from: 'saleable', to: 'reserved', qtyBase: take,
      sourceType: 'sale_order', sourceId: order.id, reason: `Reserved for sale order ${order.order_no}`, actorUserId: ctx.actor.userId, businessDate: bd, now,
    })
    db.prepare(
      `INSERT INTO reservations(id, store_id, lot_id, product_id, qty_base, status, source_type, source_id, expires_at, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, 'active', 'sale_order', ?, ?, ?, ?)`,
    ).run(reservationId, storeId, lot.id, line.product_id, take, order.id, expiresAtForOrder(order), ctx.actor.userId, now.toISOString())
    allocations.push({ reservationId, lotId: lot.id, batchNo: lot.batch_no, expiryDate: lot.expiry_date, qtyBase: take })
    remaining -= take
  }
  return { allocations, reservedBase: takeDesired, availableBase: available }
}

export function reserveSaleOrder(ctx: ServiceContext, orderId: string, input: SaleOrderReserveInput): Record<string, unknown> {
  assertManage(ctx)
  return withImmediate(ctx.db, () => {
    const db = ctx.db
    const storeId = ctx.actor.storeId
    const now = ctx.now()
    const bd = businessDate(ctx)
    expireStaleReservations(ctx, { now })
    const order = loadOrder(db, storeId, orderId)
    if (order.status === 'cancelled') throw conflict('ORDER_CANCELLED', 'A cancelled order cannot be reserved', { orderId })
    if (order.status === 'expired') throw conflict('ORDER_EXPIRED', 'An expired order cannot be reserved', { orderId })
    if (!['confirmed', 'partially_fulfilled'].includes(order.status)) throw conflict('ORDER_NOT_CONFIRMED', 'Confirm the order before reserving stock', { orderId, status: order.status })
    const progress = computeProgress(db, storeId, orderId)
    if (progress.deliveredOpenBase > 0) {
      throw conflict('ORDER_HAS_OPEN_CHALLANS', 'Delivered goods on an issued delivery challan are protected; invoice from the challan (or cancel the uninvoiced challan) before releasing or re-picking holds', {
        orderId, deliveredOpenBase: progress.deliveredOpenBase, deliveredOpenPaidBase: progress.deliveredOpenPaidBase, deliveredOpenFreeBase: progress.deliveredOpenFreeBase,
      })
    }
    const byLine = new Map(progress.lines.map((p) => [p.line.id, p]))
    const targetLines: Array<{ p: OrderLineProgress; paidBase: number; freeBase: number }> = []
    if (input.items && input.items.length > 0) {
      const seen = new Set<string>()
      for (const item of input.items) {
        if (seen.has(item.orderLineId)) throw badRequest('VALIDATION_ERROR', 'Duplicate orderLineId in reserve request', { orderLineId: item.orderLineId })
        seen.add(item.orderLineId)
        const p = byLine.get(item.orderLineId)
        if (!p) throw badRequest('ORDER_LINE_NOT_FOUND', 'Order line does not belong to this order', { orderLineId: item.orderLineId, orderId })
        const factor = p.paidFactor
        const paidUnits = item.qtyUnits ?? p.remainingPaidBase / factor
        const freeUnits = item.freeQtyUnits ?? (item.qtyUnits === undefined ? p.remainingFreeBase / factor : 0)
        if (!Number.isInteger(paidUnits) || !Number.isInteger(freeUnits)) throw badRequest('INVALID_QTY', 'Reserve quantities must be whole sale units', { orderLineId: item.orderLineId })
        const paidBase = paidUnits * factor
        const freeBase = freeUnits * factor
        if (paidBase > p.remainingPaidBase || freeBase > p.remainingFreeBase) throw conflict('ORDER_QTY_EXCEEDED', 'Reserve quantity exceeds the remaining ordered quantity', { orderLineId: item.orderLineId, remainingPaidBase: p.remainingPaidBase, remainingFreeBase: p.remainingFreeBase, requestedPaidBase: paidBase, requestedFreeBase: freeBase })
        targetLines.push({ p, paidBase, freeBase })
      }
    } else {
      for (const p of progress.lines) {
        if (p.remainingTotalBase <= 0) continue
        targetLines.push({ p, paidBase: p.remainingPaidBase, freeBase: p.remainingFreeBase })
      }
    }
    if (targetLines.length === 0) throw conflict('ORDER_NOTHING_TO_RESERVE', 'There is no remaining quantity to reserve on this order', { orderId })
    // Release current holds for the targeted products before re-reserving FEFO (rollback restores on error).
    const targetProducts = new Set(targetLines.map((t) => t.p.line.product_id))
    const existing = activeOrderReservations(db, storeId, orderId).filter((r) => targetProducts.has(r.product_id))
    for (const r of existing) {
      moveStockState(db, { storeId, lotId: r.lot_id, productId: r.product_id, type: 'reservation_release', from: 'reserved', to: 'saleable', qtyBase: Number(r.qty_base), sourceType: 'sale_order', sourceId: orderId, reason: `Sale order ${order.order_no} hold re-picked`, actorUserId: ctx.actor.userId, businessDate: bd, now })
      db.prepare("UPDATE reservations SET status = 'released', released_at = ? WHERE id = ? AND status = 'active'").run(now.toISOString(), r.id)
    }
    const allocationsOut: Array<Record<string, unknown>> = []
    let totalDesired = 0
    let totalReserved = 0
    let totalAvailable = 0
    for (const target of targetLines) {
      const desired = target.paidBase + target.freeBase
      totalDesired += desired
      const res = reserveOrderLineFefo(ctx, order, target.p.line, desired, now, bd)
      totalReserved += res.reservedBase
      totalAvailable += res.availableBase
      allocationsOut.push({ orderLineId: target.p.line.id, productId: target.p.line.product_id, requestedBase: desired, reservedBase: res.reservedBase, availableBase: res.availableBase, allocations: res.allocations })
    }
    if (totalReserved < totalDesired && !input.allowPartial) {
      throw conflict('INSUFFICIENT_STOCK', `Only ${totalReserved} eligible saleable base units are available to reserve; ${totalDesired} requested (shortage ${totalDesired - totalReserved})`, {
        orderId, requestedBase: totalDesired, reservedBase: totalReserved, shortageBase: totalDesired - totalReserved, lines: allocationsOut,
      })
    }
    writeAudit(db, { storeId, actorUserId: ctx.actor.userId, action: 'sale_order.reserved', entityType: 'sale_order', entityId: orderId, after: { requestedBase: totalDesired, reservedBase: totalReserved, shortageBase: Math.max(0, totalDesired - totalReserved), lines: allocationsOut }, metadata: { allowPartial: Boolean(input.allowPartial) }, now })
    return { ...buildOrderView(ctx, loadOrder(db, storeId, orderId)), reserve: { requestedBase: totalDesired, reservedBase: totalReserved, shortageBase: Math.max(0, totalDesired - totalReserved) } }
  })
}

export function releaseSaleOrderReservations(ctx: ServiceContext, orderId: string): Record<string, unknown> {
  assertManage(ctx)
  return withImmediate(ctx.db, () => {
    const db = ctx.db
    const now = ctx.now()
    const order = loadOrder(db, ctx.actor.storeId, orderId)
    if (['cancelled', 'expired', 'completed'].includes(order.status)) throw conflict('ORDER_LOCKED', 'Reservations cannot be released in this order state', { orderId, status: order.status })
    const progress = computeProgress(db, ctx.actor.storeId, orderId)
    if (progress.deliveredOpenBase > 0) {
      throw conflict('ORDER_HAS_OPEN_CHALLANS', 'Delivered goods on an issued delivery challan are protected and cannot be released; invoice from the challan or cancel the uninvoiced challan first', {
        orderId, deliveredOpenBase: progress.deliveredOpenBase, deliveredOpenPaidBase: progress.deliveredOpenPaidBase, deliveredOpenFreeBase: progress.deliveredOpenFreeBase,
      })
    }
    const released = releaseOrderReservationsInternal(ctx, order, now, `Sale order ${order.order_no} reservations released`)
    writeAudit(db, { storeId: ctx.actor.storeId, actorUserId: ctx.actor.userId, action: 'sale_order.reservations_released', entityType: 'sale_order', entityId: orderId, after: { releasedReservations: released.releasedIds.length, releasedBase: released.releasedBase }, now })
    return { ...buildOrderView(ctx, loadOrder(db, ctx.actor.storeId, orderId)), releasedBase: released.releasedBase }
  })
}

// ──────────────────────────────── Delivery challans ──────────────────────────────────────────

function loadChallanLines(db: Db, challanId: string): Array<Record<string, any>> {
  const lines = db.prepare('SELECT * FROM delivery_challan_lines WHERE challan_id = ? ORDER BY line_no, id').all(challanId) as Array<Record<string, any>>
  const lots = db.prepare('SELECT * FROM delivery_challan_line_lots WHERE challan_id = ? ORDER BY rowid').all(challanId) as Array<Record<string, any>>
  return lines.map((l) => ({ ...l, product: fromJson<Record<string, unknown>>(l.product_snapshot_json, {}), lots: lots.filter((lot) => lot.challan_line_id === l.id) }))
}

/**
 * Invoiced against a challan on the SAME net basis as computeProgress: posted invoices only,
 * voided sales contribute 0 and returns are subtracted by kind. Void/return therefore reopens
 * the delivered-not-invoiced quantity for that challan instead of leaving it "fully invoiced".
 */
function challanInvoicedBase(ctx: ServiceContext, challanId: string, orderLineId?: string): { paid: number; free: number } {
  let paid = 0
  let free = 0
  for (const link of loadLinkNets(ctx.db, ctx.actor.storeId)) {
    if (link.challan_id !== challanId) continue
    if (orderLineId && link.order_line_id !== orderLineId) continue
    paid += link.netPaidBase
    free += link.netFreeBase
  }
  return { paid, free }
}

function summaryForChallan(ctx: ServiceContext, c: ChallanRow): { totalQtyBase: number; paidQtyBase: number; freeQtyBase: number; invoicedQtyBase: number; invoicedPaidBase: number; invoicedFreeBase: number } {
  const db = ctx.db
  const agg = db
    .prepare('SELECT COALESCE(SUM(qty_base), 0) AS q, COALESCE(SUM(paid_qty_base), 0) AS p, COALESCE(SUM(free_qty_base), 0) AS f FROM delivery_challan_lines WHERE challan_id = ?')
    .get(c.id) as { q: number; p: number; f: number }
  const inv = challanInvoicedBase(ctx, c.id)
  return { totalQtyBase: Number(agg.q), paidQtyBase: Number(agg.p), freeQtyBase: Number(agg.f), invoicedQtyBase: inv.paid + inv.free, invoicedPaidBase: inv.paid, invoicedFreeBase: inv.free }
}

export function buildChallanView(ctx: ServiceContext, challan: ChallanRow): Record<string, unknown> {
  const db = ctx.db
  const order = db.prepare('SELECT order_no, reference, requested_date, source FROM sale_orders WHERE id = ?').get(challan.order_id) as { order_no: string; reference: string | null; requested_date: string; source: string } | undefined
  const lines = loadChallanLines(db, challan.id).map((l) => ({
    id: l.id,
    lineNo: l.line_no,
    orderLineId: l.order_line_id,
    productId: l.product_id,
    product: l.product,
    unitCode: l.unit_code,
    unitFactor: l.unit_factor,
    qtyUnits: Number(l.qty_units),
    freeQtyUnits: Number(l.free_qty_units),
    paidQtyBase: Number(l.paid_qty_base),
    freeQtyBase: Number(l.free_qty_base),
    qtyBase: Number(l.qty_base),
    lots: l.lots.map((lot: Record<string, any>) => ({ id: lot.id, lotId: lot.lot_id, batchNo: lot.batch_no, expiryDate: lot.expiry_date, qtyBase: Number(lot.qty_base), reservationId: lot.reservation_id })),
  }))
  // Net link basis (posted minus returns; voided = 0) — same source as computeProgress/summary.
  const links = loadLinkNets(db, ctx.actor.storeId).filter((l) => l.challan_id === challan.id)
  const invoiceMap = new Map<string, Record<string, any>>()
  for (const link of links) {
    const inv = invoiceMap.get(link.sale_id) ?? { saleId: link.sale_id, invoiceNo: link.invoice_no, status: link.sale_status, businessDate: link.business_date, totalPaise: Number(link.total_paise), netQtyBase: 0, netPaidBase: 0, netFreeBase: 0 }
    inv.netQtyBase += link.netQtyBase
    inv.netPaidBase += link.netPaidBase
    inv.netFreeBase += link.netFreeBase
    invoiceMap.set(link.sale_id, inv)
  }
  const summary = summaryForChallan(ctx, challan)
  return {
    challan: {
      id: challan.id,
      challanNo: challan.challan_no,
      status: challan.status,
      orderId: challan.order_id,
      orderNo: order?.order_no ?? null,
      orderReference: order?.reference ?? null,
      customerId: challan.customer_id,
      customer: fromJson<Record<string, unknown>>(challan.customer_snapshot_json, {}),
      businessDate: challan.business_date,
      deliveryType: challan.delivery_type,
      deliveryNote: challan.delivery_note,
      receivedBy: challan.received_by,
      vehicleRef: challan.vehicle_ref,
      notes: challan.notes,
      issuedBy: challan.issued_by,
      issuedAt: challan.issued_at,
      cancelledBy: challan.cancelled_by,
      cancelledAt: challan.cancelled_at,
      cancelReason: challan.cancel_reason,
      documentLabel: 'DELIVERY CHALLAN — NOT A TAX INVOICE',
      isTaxInvoice: false,
      stockEffect: 'none: delivery document only; stock/COGS/tax/payable arise once at the linked invoice',
      summary,
      lines,
      invoices: [...invoiceMap.values()],
    },
  }
}

export function getDeliveryChallan(ctx: ServiceContext, challanId: string): Record<string, unknown> {
  assertPermission(ctx, 'catalog.read')
  return buildChallanView(ctx, loadChallanRow(ctx.db, ctx.actor.storeId, challanId))
}

/**
 * Issue a delivery challan for (part of) an order's remaining undelivered quantity. The challan
 * snapshots the picked lots from the order's shared reservations (topping them up FEFO if the
 * requested delivery exceeds current holds). It never writes stock/ledger/tax movements.
 */
// Deliverable per line = progress.undeliveredPaidBase / undeliveredFreeBase (remaining net of
// returns minus delivered-not-invoiced on issued challans) — same net basis everywhere.

export function issueDeliveryChallan(ctx: ServiceContext, orderId: string, input: DeliveryChallanCreateInput): Record<string, unknown> {
  assertManage(ctx)
  const { idempotencyKey, ...payload } = input
  return withIdempotentOperation(
    ctx.db,
    { storeId: ctx.actor.storeId, key: idempotencyKey, operationType: 'delivery_challan.issue', payload: { orderId, challan: payload }, now: ctx.now() },
    () => {
      const db = ctx.db
      const storeId = ctx.actor.storeId
      const now = ctx.now()
      const bd = businessDate(ctx)
      expireStaleReservations(ctx, { now })
      const order = loadOrder(db, storeId, orderId)
      if (order.status === 'cancelled') throw conflict('ORDER_CANCELLED', 'A cancelled order cannot be dispatched', { orderId })
      if (order.status === 'expired') throw conflict('ORDER_EXPIRED', 'An expired order cannot be dispatched', { orderId })
      if (!['confirmed', 'partially_fulfilled'].includes(order.status)) throw conflict('ORDER_NOT_CONFIRMED', 'Confirm the order before issuing a delivery challan', { orderId, status: order.status })
      const progress = computeProgress(db, storeId, orderId)
      const byLine = new Map(progress.lines.map((p) => [p.line.id, p]))
      const challanDate = payload.challanDate && isIsoDate(payload.challanDate) ? payload.challanDate : bd
      if (payload.challanDate && !isIsoDate(payload.challanDate)) throw badRequest('INVALID_DATE', 'challanDate must be an ISO date (YYYY-MM-DD)')
      // Deliverable per line = ordered − invoiced (net of returns) − already delivered on issued challans.
      const targets: Array<{ p: OrderLineProgress; paidBase: number; freeBase: number }> = []
      if (payload.items && payload.items.length > 0) {
        const seen = new Set<string>()
        for (const item of payload.items) {
          if (seen.has(item.orderLineId)) throw badRequest('VALIDATION_ERROR', 'Duplicate orderLineId in challan request', { orderLineId: item.orderLineId })
          seen.add(item.orderLineId)
          const p = byLine.get(item.orderLineId)
          if (!p) throw badRequest('ORDER_LINE_NOT_FOUND', 'Order line does not belong to this order', { orderLineId: item.orderLineId, orderId })
          const factor = p.paidFactor
          const paidBase = item.qtyUnits * factor
          const freeBase = (item.freeQtyUnits ?? 0) * factor
          const deliverablePaid = p.undeliveredPaidBase
          const deliverableFree = p.undeliveredFreeBase
          if (paidBase > deliverablePaid || freeBase > deliverableFree) {
            throw conflict('CHALLAN_QTY_EXCEEDED', 'Challan quantity exceeds the remaining undelivered order quantity', {
              orderLineId: item.orderLineId, deliverablePaidBase: deliverablePaid, deliverableFreeBase: deliverableFree, requestedPaidBase: paidBase, requestedFreeBase: freeBase,
            })
          }
          if (paidBase + freeBase > 0) targets.push({ p, paidBase, freeBase })
        }
      } else {
        for (const p of progress.lines) {
          const paidBase = p.undeliveredPaidBase
          const freeBase = p.undeliveredFreeBase
          if (paidBase + freeBase > 0) targets.push({ p, paidBase, freeBase })
        }
      }
      if (targets.length === 0) throw conflict('ORDER_NOTHING_TO_DELIVER', 'There is no undelivered remaining quantity to put on a challan', { orderId })
      // Ensure the order has enough shared reservations for the delivery; top up FEFO if needed.
      const needByProduct = new Map<string, number>()
      for (const t of targets) needByProduct.set(t.p.line.product_id, (needByProduct.get(t.p.line.product_id) ?? 0) + t.paidBase + t.freeBase)
      for (const [productId, need] of needByProduct) {
        const held = activeOrderReservations(db, storeId, orderId, productId).reduce((s, r) => s + Number(r.qty_base), 0)
        let deficit = need - held
        if (deficit <= 0) continue
        const line = targets.find((t) => t.p.line.product_id === productId)!.p.line
        const lots = listEligibleLots(db, storeId, productId, bd)
        const available = lots.reduce((s, lot) => s + lot.saleable, 0)
        if (available < deficit) {
          throw conflict('INSUFFICIENT_STOCK', `Only ${available} eligible saleable base units are available to pick for this challan; ${deficit} more needed for the requested delivery`, {
            orderId, productId, heldBase: held, requestedBase: need, availableBase: available, shortageBase: deficit - available,
          })
        }
        for (const lot of lots) {
          if (deficit <= 0) break
          const take = Math.min(deficit, lot.saleable)
          if (take <= 0) continue
          const reservationId = newId()
          moveStockState(db, { storeId, lotId: lot.id, productId, type: 'reservation', from: 'saleable', to: 'reserved', qtyBase: take, sourceType: 'sale_order', sourceId: orderId, reason: `Picked for sale order ${order.order_no} delivery challan`, actorUserId: ctx.actor.userId, businessDate: bd, now })
          db.prepare(
            `INSERT INTO reservations(id, store_id, lot_id, product_id, qty_base, status, source_type, source_id, expires_at, created_by, created_at) VALUES (?, ?, ?, ?, ?, 'active', 'sale_order', ?, ?, ?, ?)`,
          ).run(reservationId, storeId, lot.id, productId, take, orderId, expiresAtForOrder(order), ctx.actor.userId, now.toISOString())
          deficit -= take
        }
      }
      // Snapshot lots + convert the covering order holds into PROTECTED delivery pins owned by
      // this challan (source_type='delivery_challan', source_id=challanId, no expiry). This is a
      // ownership split of already-reserved stock (no stock movement): order release/re-pick only
      // touches source_type='sale_order' rows and is blocked while delivered-open qty exists, so
      // delivered goods can never be released to walk-in saleable or re-picked on other lots.
      const challanId = newId()
      const challanNo = nextDocNo(db, storeId, 'delivery_challans', 'challan_no', 'DC')
      const nowIso = now.toISOString()
      db.prepare(
        `INSERT INTO delivery_challans(id, store_id, challan_no, order_id, customer_id, customer_snapshot_json, business_date, delivery_type, delivery_note, received_by, vehicle_ref, notes, status, issued_by, issued_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'issued', ?, ?, ?, ?)`,
      ).run(
        challanId, storeId, challanNo, orderId, order.customer_id, order.customer_snapshot_json, challanDate, order.delivery_type,
        payload.deliveryNote === undefined ? order.delivery_note : cleanText(payload.deliveryNote, 500), cleanText(payload.receivedBy, 120), cleanText(payload.vehicleRef, 120),
        cleanText(payload.notes, 1000) ?? cleanText(order.notes, 1000), ctx.actor.userId, nowIso, nowIso, nowIso,
      )
      const insertLine = db.prepare(
        `INSERT INTO delivery_challan_lines(id, challan_id, store_id, line_no, order_line_id, product_id, product_snapshot_json, unit_code, unit_factor, qty_units, free_qty_units, paid_qty_base, free_qty_base, qty_base, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      const insertLot = db.prepare(
        `INSERT INTO delivery_challan_line_lots(id, challan_id, challan_line_id, store_id, lot_id, product_id, batch_no, expiry_date, qty_base, reservation_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      let lineNo = 0
      const issuedLines: Array<Record<string, unknown>> = []
      for (const target of targets) {
        const line = target.p.line
        const need = target.paidBase + target.freeBase
        // FEFO order over the order's active holds (lot expiry, then lot id).
        const holds = activeOrderReservations(db, storeId, orderId, line.product_id)
          .map((r) => {
            const lot = db.prepare('SELECT batch_no, expiry_date FROM lots WHERE id = ?').get(r.lot_id) as { batch_no: string; expiry_date: string } | undefined
            return lot ? { ...r, batchNo: lot.batch_no, expiryDate: lot.expiry_date } : null
          })
          .filter((r): r is NonNullable<typeof r> => r !== null)
          .sort((a, b) => a.expiryDate.localeCompare(b.expiryDate) || a.lot_id.localeCompare(b.lot_id) || a.created_at.localeCompare(b.created_at))
        let remaining = need
        const use: Array<{ lotId: string; batchNo: string; expiryDate: string; qtyBase: number; reservationId: string }> = []
        for (const hold of holds) {
          if (remaining <= 0) break
          const heldQty = Number(hold.qty_base)
          const take = Math.min(remaining, heldQty)
          if (take <= 0) continue
          const pinId = newId()
          db.prepare(
            `INSERT INTO reservations(id, store_id, lot_id, product_id, qty_base, status, source_type, source_id, expires_at, created_by, created_at)
             VALUES (?, ?, ?, ?, ?, 'active', 'delivery_challan', ?, NULL, ?, ?)`,
          ).run(pinId, storeId, hold.lot_id, line.product_id, take, challanId, ctx.actor.userId, nowIso)
          if (take === heldQty) {
            // Ownership moved to the challan pin; stock stays reserved (no state movement).
            db.prepare("UPDATE reservations SET status = 'released', released_at = ? WHERE id = ? AND status = 'active'").run(nowIso, hold.id)
          } else {
            db.prepare('UPDATE reservations SET qty_base = qty_base - ? WHERE id = ? AND status = ?').run(take, hold.id, 'active')
          }
          use.push({ lotId: hold.lot_id, batchNo: hold.batchNo, expiryDate: hold.expiryDate, qtyBase: take, reservationId: pinId })
          remaining -= take
        }
        if (remaining > 0) throw conflict('HOLD_UNAVAILABLE', 'Reserved stock could not cover the challan quantity; retry after re-reserving', { orderId, productId: line.product_id, missingBase: remaining })
        lineNo += 1
        const chLineId = newId()
        const factor = target.p.paidFactor
        const paidUnits = target.paidBase / factor
        const freeUnits = target.freeBase / factor
        insertLine.run(chLineId, challanId, storeId, lineNo, line.id, line.product_id, line.product_snapshot_json, line.unit_code, factor, paidUnits, freeUnits, target.paidBase, target.freeBase, need, nowIso)
        for (const lot of use) insertLot.run(newId(), challanId, chLineId, storeId, lot.lotId, line.product_id, lot.batchNo, lot.expiryDate, lot.qtyBase, lot.reservationId, nowIso)
        issuedLines.push({ orderLineId: line.id, productId: line.product_id, qtyUnits: paidUnits, freeQtyUnits: freeUnits, qtyBase: need, lots: use.map((u) => ({ lotId: u.lotId, batchNo: u.batchNo, expiryDate: u.expiryDate, qtyBase: u.qtyBase })) })
      }
      // Seal the challan: no further lines/lots can be inserted (DB insert guards enforce this).
      db.prepare('UPDATE delivery_challans SET lines_locked = 1 WHERE id = ? AND store_id = ?').run(challanId, storeId)
      writeAudit(db, {
        storeId, actorUserId: ctx.actor.userId, action: 'delivery_challan.issued', entityType: 'delivery_challan', entityId: challanId,
        after: { challanNo, orderId, orderNo: order.order_no, businessDate: challanDate, lines: issuedLines, stockEffect: 'none', isTaxInvoice: false }, now,
      })
      writeAudit(db, { storeId, actorUserId: ctx.actor.userId, action: 'sale_order.challan_issued', entityType: 'sale_order', entityId: orderId, after: { challanId, challanNo, lines: issuedLines }, now })
      return { challan: buildChallanView(ctx, loadChallanRow(db, storeId, challanId)), order: buildOrderView(ctx, loadOrder(db, storeId, orderId)) }
    },
  )
}

export function cancelDeliveryChallan(ctx: ServiceContext, challanId: string, input: { reason: string }): Record<string, unknown> {
  // Unauthorised reversals: only the owner holds sale.void; cashier/pharmacist get 403.
  assertPermission(ctx, 'sale.void')
  return withImmediate(ctx.db, () => {
    const db = ctx.db
    const storeId = ctx.actor.storeId
    const now = ctx.now()
    const bd = businessDate(ctx)
    const challan = loadChallanRow(db, storeId, challanId)
    if (challan.status === 'cancelled') return buildChallanView(ctx, challan)
    // Net basis: a fully voided or fully returned invoice no longer blocks cancellation;
    // any remaining posted (net) invoiced quantity keeps the challan locked.
    const invoiced = challanInvoicedBase(ctx, challanId)
    if (invoiced.paid + invoiced.free > 0) {
      throw conflict('CHALLAN_INVOICED', 'This challan still has invoiced quantity (posted net of returns) and cannot be cancelled; use the invoice void/return path or cancel only after it is fully reversed', {
        challanId, netInvoicedPaidBase: invoiced.paid, netInvoicedFreeBase: invoiced.free, netInvoicedQtyBase: invoiced.paid + invoiced.free,
      })
    }
    // Release this challan's protected delivery pins back to saleable; delivered qty drops off,
    // so the quantity becomes undelivered/remaining again (order-level holds are untouched).
    const pins = activeChallanPins(db, storeId, challanId)
    for (const pin of pins) {
      moveStockState(db, { storeId, lotId: pin.lot_id, productId: pin.product_id, type: 'reservation_release', from: 'reserved', to: 'saleable', qtyBase: Number(pin.qty_base), sourceType: 'delivery_challan', sourceId: challanId, reason: `Delivery challan ${challan.challan_no} cancelled`, actorUserId: ctx.actor.userId, businessDate: bd, now })
      db.prepare("UPDATE reservations SET status = 'released', released_at = ? WHERE id = ? AND status = 'active'").run(now.toISOString(), pin.id)
    }
    db.prepare("UPDATE delivery_challans SET status = 'cancelled', cancelled_by = ?, cancelled_at = ?, cancel_reason = ?, updated_at = ? WHERE id = ? AND store_id = ?").run(ctx.actor.userId, now.toISOString(), cleanText(input.reason, 400) ?? 'Cancelled', now.toISOString(), challanId, storeId)
    writeAudit(db, { storeId, actorUserId: ctx.actor.userId, action: 'delivery_challan.cancelled', entityType: 'delivery_challan', entityId: challanId, reason: input.reason, before: { status: 'issued', challanNo: challan.challan_no }, after: { status: 'cancelled', releasedPins: pins.length, releasedBase: pins.reduce((s, p) => s + Number(p.qty_base), 0), netInvoicedBase: 0 }, now })
    return buildChallanView(ctx, loadChallanRow(db, storeId, challanId))
  })
}

// ──────────────────────────────── Invoice preview / posting ──────────────────────────────────

interface InvoicePlanLine {
  orderLine: OrderLineRow
  qtyUnits: number
  freeQtyUnits: number
  paidBase: number
  freeBase: number
  totalBase: number
  item: Record<string, unknown>
}

function buildInvoicePlan(
  ctx: ServiceContext,
  order: OrderRow,
  input: { items?: Array<{ orderLineId: string; qtyUnits: number; freeQtyUnits?: number }>; challanId?: string | null },
): { lines: InvoicePlanLine[]; challan: ChallanRow | null; progress: OrderProgress } {
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const progress = computeProgress(db, storeId, order.id)
  const byLine = new Map(progress.lines.map((p) => [p.line.id, p]))
  let challan: ChallanRow | null = null
  if (input.challanId) {
    challan = loadChallanRow(db, storeId, input.challanId)
    if (challan.order_id !== order.id) throw conflict('CHALLAN_ORDER_MISMATCH', 'The delivery challan does not belong to this sale order', { orderId: order.id, challanId: challan.id })
    if (challan.status !== 'issued') throw conflict('CHALLAN_CANCELLED', 'A cancelled delivery challan cannot be invoiced', { challanId: challan.id })
  }
  const requested: Array<{ orderLineId: string; qtyUnits: number; freeQtyUnits?: number }> =
    input.items && input.items.length > 0
      ? input.items
      : (() => {
          if (challan) {
            const rows = db.prepare('SELECT order_line_id, qty_units, free_qty_units, paid_qty_base, free_qty_base FROM delivery_challan_lines WHERE challan_id = ? ORDER BY line_no').all(challan.id) as Array<{ order_line_id: string; qty_units: number; free_qty_units: number; paid_qty_base: number; free_qty_base: number }>
            return rows
              .map((r) => {
                const already = challanInvoicedBase(ctx, challan!.id, r.order_line_id)
                const remainingPaid = Math.max(0, Number(r.paid_qty_base) - already.paid)
                const remainingFree = Math.max(0, Number(r.free_qty_base) - already.free)
                const line = byLine.get(r.order_line_id)?.line
                if (!line) return null
                return { orderLineId: r.order_line_id, qtyUnits: remainingPaid / Number(line.unit_factor), freeQtyUnits: remainingFree / Number(line.unit_factor) }
              })
              .filter((v): v is { orderLineId: string; qtyUnits: number; freeQtyUnits: number } => Boolean(v && (v.qtyUnits > 0 || v.freeQtyUnits > 0)))
          }
          // Direct-from-order invoices cover only the undelivered remaining quantity; delivered
          // qty is protected on its challan and can only be invoiced from that challan.
          return progress.lines
            .filter((p) => p.undeliveredTotalBase > 0)
            .map((p) => ({ orderLineId: p.line.id, qtyUnits: p.undeliveredPaidBase / p.paidFactor, freeQtyUnits: p.undeliveredFreeBase / p.paidFactor }))
        })()
  const seen = new Set<string>()
  const lines: InvoicePlanLine[] = []
  for (const req of requested) {
    if (seen.has(req.orderLineId)) throw badRequest('VALIDATION_ERROR', 'Duplicate orderLineId in invoice request', { orderLineId: req.orderLineId })
    seen.add(req.orderLineId)
    const p = byLine.get(req.orderLineId)
    if (!p) throw badRequest('ORDER_LINE_NOT_FOUND', 'Order line does not belong to this order', { orderLineId: req.orderLineId, orderId: order.id })
    if (!Number.isInteger(req.qtyUnits) || !Number.isInteger(req.freeQtyUnits ?? 0) || req.qtyUnits < 0 || (req.freeQtyUnits ?? 0) < 0) throw badRequest('INVALID_QTY', 'Invoice quantities must be whole non-negative sale units', { orderLineId: req.orderLineId })
    const freeUnits = req.freeQtyUnits ?? 0
    if (req.qtyUnits === 0 && freeUnits === 0) continue
    if (challan) {
      const cl = db.prepare('SELECT paid_qty_base, free_qty_base FROM delivery_challan_lines WHERE challan_id = ? AND order_line_id = ?').get(challan.id, p.line.id) as { paid_qty_base: number; free_qty_base: number } | undefined
      if (!cl) throw conflict('CHALLAN_LINE_MISMATCH', 'The invoice line is not on the delivery challan', { orderLineId: p.line.id, challanId: challan.id })
      const already = challanInvoicedBase(ctx, challan.id, p.line.id)
      const challanRemainingPaid = Math.max(0, Number(cl.paid_qty_base) - already.paid)
      const challanRemainingFree = Math.max(0, Number(cl.free_qty_base) - already.free)
      const paidBase = req.qtyUnits * p.paidFactor
      const freeBase = freeUnits * p.paidFactor
      if (paidBase > challanRemainingPaid || freeBase > challanRemainingFree) {
        throw conflict('CHALLAN_QTY_EXCEEDED', 'Invoice quantity exceeds the challan’s delivered-not-yet-invoiced quantity', { orderLineId: p.line.id, challanId: challan.id, challanRemainingPaidBase: challanRemainingPaid, challanRemainingFreeBase: challanRemainingFree, requestedPaidBase: paidBase, requestedFreeBase: freeBase })
      }
    }
    const paidBase = req.qtyUnits * p.paidFactor
    const freeBase = freeUnits * p.paidFactor
    if (paidBase > p.remainingPaidBase || freeBase > p.remainingFreeBase) {
      throw conflict('ORDER_QTY_EXCEEDED', 'Invoice quantity exceeds the remaining ordered quantity', {
        orderLineId: p.line.id, remainingPaidBase: p.remainingPaidBase, remainingFreeBase: p.remainingFreeBase, remainingPaidUnits: p.remainingPaidBase / p.paidFactor, remainingFreeUnits: p.remainingFreeBase / p.paidFactor, requestedPaidBase: paidBase, requestedFreeBase: freeBase,
      })
    }
    if (!challan) {
      // Never let a direct invoice cover delivered-not-invoiced qty (those goods are protected
      // on their delivery challan and must be invoiced from that challan with pinned lots).
      if (paidBase > p.undeliveredPaidBase || freeBase > p.undeliveredFreeBase) {
        throw conflict('CHALLAN_HOLD_PROTECTED', 'Delivered quantity is protected on an issued delivery challan and must be invoiced from that challan; a direct invoice can cover only the remaining undelivered quantity', {
          orderLineId: p.line.id, deliveredOpenPaidBase: p.deliveredOpenPaidBase, deliveredOpenFreeBase: p.deliveredOpenFreeBase,
          undeliveredPaidBase: p.undeliveredPaidBase, undeliveredFreeBase: p.undeliveredFreeBase, requestedPaidBase: paidBase, requestedFreeBase: freeBase,
        })
      }
    }
    const l = p.line
    // Pass the scheme only when free units are actually claimed on this invoice; paid-only partials
    // do not depend on the scheme and must not fail because a scheme was later archived.
    const item: Record<string, unknown> = {
      productId: l.product_id,
      unitCode: l.unit_code,
      qtyUnits: req.qtyUnits,
      ...(freeUnits > 0
        ? {
            ...(l.trade_scheme_id ? { tradeSchemeId: l.trade_scheme_id } : {}),
            freeQtyUnits: freeUnits,
          }
        : {}),
      ...(l.price_basis === 'manual_override'
        ? { manualRatePaise: Number(l.unit_price_paise), overrideReason: l.override_reason ?? 'Order override' }
        : {}),
    }
    lines.push({ orderLine: l, qtyUnits: req.qtyUnits, freeQtyUnits: freeUnits, paidBase, freeBase, totalBase: paidBase + freeBase, item })
  }
  if (lines.length === 0) {
    if (progress.deliveredOpenBase > 0) {
      throw conflict('CHALLAN_HOLD_PROTECTED', 'The remaining ordered quantity is on issued delivery challan(s); invoice it from the challan (or cancel the uninvoiced challan first)', {
        orderId: order.id, deliveredOpenBase: progress.deliveredOpenBase, deliveredOpenPaidBase: progress.deliveredOpenPaidBase, deliveredOpenFreeBase: progress.deliveredOpenFreeBase,
      })
    }
    throw conflict('ORDER_NOTHING_TO_INVOICE', 'There is no remaining quantity to invoice on this order', { orderId: order.id })
  }
  return { lines, challan, progress }
}

function pricingChangeFields(order: OrderRow, orderLine: OrderLineRow, quote: QuoteView, index: number, freeUnits: number): { fields: string[]; snapshot: Record<string, unknown>; current: Record<string, unknown> } {
  const ql = quote.lines[index] as Record<string, any>
  const w = quote.wholesale!.lines[index]
  const fields: string[] = []
  if (Number(orderLine.unit_price_paise) !== Number(ql.unitPricePaise)) fields.push('unitPricePaise')
  if ((orderLine.price_basis ?? null) !== (w.basis ?? null)) fields.push('priceBasis')
  if ((orderLine.price_rule_id ?? null) !== (w.rule?.id ?? null)) fields.push('priceRule')
  if ((orderLine.price_rule_code ?? null) !== (w.rule?.code ?? null)) fields.push('priceRuleCode')
  if (Number(orderLine.price_rule_rate_paise ?? 0) !== Number(w.rule?.ratePaise ?? 0)) fields.push('ruleRatePaise')
  if (Number(orderLine.price_rule_discount_bp ?? 0) !== Number(w.rule?.discountBp ?? 0)) fields.push('ruleDiscountBp')
  if (Number(orderLine.tax_rate_bp) !== Number(ql.taxRateBp)) fields.push('taxRateBp')
  if (Boolean(orderLine.tax_inclusive) !== Boolean(ql.taxInclusive)) fields.push('taxInclusive')
  if ((orderLine.override_reason ?? null) !== (w.override?.reason ?? null)) fields.push('overrideReason')
  if (freeUnits > 0) {
    if ((orderLine.trade_scheme_id ?? null) !== (w.scheme?.id ?? null)) fields.push('tradeScheme')
    if ((orderLine.trade_scheme_code ?? null) !== (w.scheme?.code ?? null)) fields.push('tradeSchemeCode')
  }
  const orderPolicy = order.wholesale_policy ?? null
  const quotePolicy = quote.wholesale!.policy.schemeGstPolicy ?? null
  const orderRef = order.wholesale_policy_reference ?? null
  const quoteRef = quote.wholesale!.policy.policyReference ?? null
  if (freeUnits > 0 && (orderPolicy !== quotePolicy || orderRef !== quoteRef)) fields.push('wholesalePolicy')
  return {
    fields,
    snapshot: {
      unitPricePaise: Number(orderLine.unit_price_paise), priceBasis: orderLine.price_basis, priceRuleCode: orderLine.price_rule_code,
      ruleRatePaise: orderLine.price_rule_rate_paise, ruleDiscountBp: orderLine.price_rule_discount_bp, tradeSchemeCode: orderLine.trade_scheme_code,
      taxRateBp: Number(orderLine.tax_rate_bp), taxInclusive: Boolean(orderLine.tax_inclusive), unitMrpPaise: Number(orderLine.unit_mrp_paise),
      wholesalePolicy: orderPolicy, wholesalePolicyReference: orderRef,
    },
    current: {
      unitPricePaise: Number(ql.unitPricePaise), priceBasis: w.basis, priceRuleCode: w.rule?.code ?? null,
      ruleRatePaise: w.rule?.ratePaise ?? null, ruleDiscountBp: w.rule?.discountBp ?? null, tradeSchemeCode: w.scheme?.code ?? null,
      taxRateBp: Number(ql.taxRateBp), taxInclusive: Boolean(ql.taxInclusive), unitMrpPaise: Number(ql.unitMrpPaise),
      wholesalePolicy: quotePolicy, wholesalePolicyReference: quoteRef,
    },
  }
}

interface InvoiceComputation {
  lines: InvoicePlanLine[]
  challan: ChallanRow | null
  quote: QuoteView
  changes: Array<{ orderLineId: string; productId: string; fields: string[]; snapshot: Record<string, unknown>; current: Record<string, unknown> }>
  fields: Array<Record<string, unknown>>
}

function computeInvoicePricing(ctx: ServiceContext, order: OrderRow, input: SaleOrderInvoicePreviewInput): InvoiceComputation {
  const storeId = ctx.actor.storeId
  if (!['confirmed', 'partially_fulfilled'].includes(order.status)) {
    if (order.status === 'draft' || order.status === 'on_hold') throw conflict('ORDER_NOT_CONFIRMED', 'Confirm the order before invoicing', { orderId: order.id, status: order.status })
    if (order.status === 'completed') throw conflict('ORDER_COMPLETED', 'This order is fully invoiced', { orderId: order.id })
    if (order.status === 'cancelled') throw conflict('ORDER_CANCELLED', 'A cancelled order cannot be invoiced', { orderId: order.id })
    throw conflict('ORDER_EXPIRED', 'An expired order cannot be invoiced', { orderId: order.id })
  }
  const plan = buildInvoicePlan(ctx, order, input)
  const quote = quoteSale(ctx, {
    customerId: order.customer_id,
    saleMode: 'wholesale',
    items: plan.lines.map((l) => l.item) as never,
    roundOff: input.roundOff ?? false,
  }, { allowShortage: true })
  if (!quote.wholesale) throw badRequest('WHOLESALE_MODE_REQUIRED', 'Sale order invoices use explicit wholesale pricing')
  const changes: InvoiceComputation['changes'] = []
  plan.lines.forEach((line, index) => {
    const cmp = pricingChangeFields(order, line.orderLine, quote, index, line.freeQtyUnits)
    if (cmp.fields.length > 0) changes.push({ orderLineId: line.orderLine.id, productId: line.orderLine.product_id, ...cmp })
  })
  const fields = plan.lines.map((line, index) => {
    const ql = quote.lines[index] as Record<string, any>
    const w = quote.wholesale!.lines[index]
    return {
      orderLineId: line.orderLine.id,
      productId: line.orderLine.product_id,
      name: (fromJson<Record<string, any>>(line.orderLine.product_snapshot_json, {}) as Record<string, any>).name ?? '',
      qtyUnits: line.qtyUnits,
      freeQtyUnits: line.freeQtyUnits,
      unitCode: line.orderLine.unit_code,
      unitPricePaise: Number(ql.unitPricePaise),
      priceBasis: w.basis,
      priceBasisLabel: w.basisLabel,
      ruleCode: w.rule?.code ?? null,
      schemeCode: w.scheme?.code ?? null,
      grossPaise: Number(ql.grossPaise),
      discountPaise: Number(ql.discountPaise),
      taxablePaise: Number(ql.taxablePaise),
      taxRateBp: Number(ql.taxRateBp),
      taxInclusive: Boolean(ql.taxInclusive),
      cgstPaise: Number(ql.cgstPaise),
      sgstPaise: Number(ql.sgstPaise),
      igstPaise: Number(ql.igstPaise),
      lineTotalPaise: Number(ql.lineTotalPaise),
    }
  })
  return { lines: plan.lines, challan: plan.challan, quote, changes, fields }
}

export function previewSaleOrderInvoice(ctx: ServiceContext, orderId: string, input: SaleOrderInvoicePreviewInput): Record<string, unknown> {
  assertPermission(ctx, 'sale_order.manage')
  return withImmediate(ctx.db, () => {
    const now = ctx.now()
    expireStaleReservations(ctx, { now })
    expireDueOrders(ctx, now)
    let order = loadOrder(ctx.db, ctx.actor.storeId, orderId)
    order = reconcileOrderStatus(ctx, order, now)
    const computed = computeInvoicePricing(ctx, order, input)
    const totals = computed.quote.totals as Record<string, any>
    return {
      orderId: order.id,
      orderNo: order.order_no,
      orderStatus: order.status,
      challanId: computed.challan?.id ?? null,
      challanNo: computed.challan?.challan_no ?? null,
      lines: computed.fields,
      totals: {
        grossPaise: Number(totals.grossPaise ?? 0),
        discountPaise: Number(totals.discountPaise ?? 0),
        taxablePaise: Number(totals.taxablePaise ?? 0),
        cgstPaise: Number(totals.cgstPaise ?? 0),
        sgstPaise: Number(totals.sgstPaise ?? 0),
        igstPaise: Number(totals.igstPaise ?? 0),
        roundoffPaise: Number(totals.roundoffPaise ?? 0),
        totalPaise: Number(totals.totalPaise ?? 0),
      },
      changes: computed.changes,
      changed: computed.changes.length > 0,
      canPost: computed.changes.length === 0,
      warnings: computed.quote.warnings,
      policy: computed.quote.wholesale!.policy,
      items: computed.lines.map((l) => ({ orderLineId: l.orderLine.id, qtyUnits: l.qtyUnits, freeQtyUnits: l.freeQtyUnits })),
    }
  })
}

/**
 * Prepare protected delivery pins for a challan invoice and compute the exact FEFO lot slice
 * (over the challan's delivered-not-yet-invoiced lots, net of voided invoices) that the sale must
 * consume. Initial invoices already have pins from challan issue; voided invoices consume them, so
 * the reopened committed quantity is re-pinned from the same lots (saleable) when available — a
 * returned/quarantined or otherwise unavailable lot fails HOLD_UNAVAILABLE instead of silently
 * choosing different stock. `verify` after createSale compares sale_line_lots to this expectation.
 */
function prepareChallanDeliveryPins(
  ctx: ServiceContext,
  challan: ChallanRow,
  lines: InvoicePlanLine[],
  now: Date,
  bd: string,
): { expectedByLine: Map<string, Array<{ lotId: string; qtyBase: number }>>; reservationIds: string[] } {
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const expectedByLine = new Map<string, Array<{ lotId: string; qtyBase: number }>>()
  for (const line of lines) {
    const orderLineId = line.orderLine.id
    const need = line.paidBase + line.freeBase
    const cl = db.prepare('SELECT id FROM delivery_challan_lines WHERE challan_id = ? AND order_line_id = ?').get(challan.id, orderLineId) as { id: string } | undefined
    if (!cl) throw conflict('CHALLAN_LINE_MISMATCH', 'The invoice line is not on the delivery challan', { orderLineId, challanId: challan.id })
    const challanLots = db
      .prepare('SELECT lot_id, batch_no, expiry_date, qty_base FROM delivery_challan_line_lots WHERE challan_line_id = ? ORDER BY rowid ASC')
      .all(cl.id) as Array<{ lot_id: string; batch_no: string; expiry_date: string; qty_base: number }>
    // Lot-level quantity already consumed by posted (non-voided) invoices for this challan line.
    // Returns deliberately do not credit lots here: returned stock is quarantined, so re-invoicing
    // a returned quantity cannot silently take a different lot; it must fail HOLD_UNAVAILABLE until
    // stock is released back or the challan is re-issued. Voided invoices are excluded → re-pin path.
    const consumed = db
      .prepare(
        `SELECT sll.lot_id AS lot_id, SUM(sll.qty_base) AS q
         FROM sale_order_sale_lines sol JOIN sales s ON s.id = sol.sale_id AND s.store_id = sol.store_id
         JOIN sale_line_lots sll ON sll.sale_line_id = sol.sale_line_id
         WHERE sol.store_id = ? AND sol.challan_id = ? AND sol.order_line_id = ? AND s.status = 'posted'
         GROUP BY sll.lot_id`,
      )
      .all(storeId, challan.id, orderLineId) as Array<{ lot_id: string; q: number }>
    const consumedByLot = new Map(consumed.map((r) => [r.lot_id, Number(r.q)]))
    const remainingLots = challanLots
      .map((l) => ({ ...l, remaining: Math.max(0, Number(l.qty_base) - (consumedByLot.get(l.lot_id) ?? 0)) }))
      .filter((l) => l.remaining > 0)
    // expected FEFO slice over the remaining challan lots (expiry, then challan snapshot order)
    let needLeft = need
    const expected: Array<{ lotId: string; qtyBase: number }> = []
    for (const lot of remainingLots) {
      if (needLeft <= 0) break
      const take = Math.min(needLeft, lot.remaining)
      if (take <= 0) continue
      expected.push({ lotId: lot.lot_id, qtyBase: take })
      needLeft -= take
    }
    if (needLeft > 0) {
      throw conflict('HOLD_UNAVAILABLE', 'The delivered lots on this challan are no longer available to invoice for this quantity (for example a returned/quarantined balance); restore/re-challan the goods or cancel the remaining challan', {
        challanId: challan.id, orderLineId, neededBase: need, availableChallanLotBase: need - needLeft, shortfallBase: needLeft,
      })
    }
    // Active protected pins for this challan/product; top up from the SAME lot's saleable stock if
    // a voided invoice consumed its pin. Never substitute a different lot.
    const pins = activeChallanPins(db, storeId, challan.id, line.orderLine.product_id)
    const pinByLot = new Map<string, number>()
    for (const pin of pins) pinByLot.set(pin.lot_id, (pinByLot.get(pin.lot_id) ?? 0) + Number(pin.qty_base))
    for (const exp of expected) {
      const held = pinByLot.get(exp.lotId) ?? 0
      let deficit = exp.qtyBase - held
      if (deficit <= 0) continue
      const saleableRow = db
        .prepare("SELECT COALESCE(SUM(CASE WHEN state = 'saleable' THEN qty_delta ELSE 0 END), 0) AS q FROM stock_movements WHERE store_id = ? AND lot_id = ?")
        .get(storeId, exp.lotId) as { q: number }
      const saleable = Number(saleableRow.q ?? 0)
      if (saleable < deficit) {
        throw conflict('HOLD_UNAVAILABLE', 'The protected delivery hold for this lot is missing and cannot be restored from saleable stock (returned/quarantined?); restore the lot or re-challan', {
          challanId: challan.id, orderLineId, lotId: exp.lotId, pinQtyBase: held, expectedQtyBase: exp.qtyBase, saleableQtyBase: saleable, deficitBase: deficit,
        })
      }
      const pinId = newId()
      moveStockState(db, { storeId, lotId: exp.lotId, productId: line.orderLine.product_id, type: 'reservation', from: 'saleable', to: 'reserved', qtyBase: deficit, sourceType: 'delivery_challan', sourceId: challan.id, reason: `Re-pin reopened delivered quantity for challan ${challan.challan_no}`, actorUserId: ctx.actor.userId, businessDate: bd, now })
      db.prepare(
        `INSERT INTO reservations(id, store_id, lot_id, product_id, qty_base, status, source_type, source_id, expires_at, created_by, created_at) VALUES (?, ?, ?, ?, ?, 'active', 'delivery_challan', ?, NULL, ?, ?)`,
      ).run(pinId, storeId, exp.lotId, line.orderLine.product_id, deficit, challan.id, ctx.actor.userId, now.toISOString())
      pinByLot.set(exp.lotId, held + deficit)
    }
    expectedByLine.set(orderLineId, expected)
  }
  const products = new Set(lines.map((l) => l.orderLine.product_id))
  const reservationIds = activeChallanPins(db, storeId, challan.id).filter((p) => products.has(p.product_id)).map((p) => p.id)
  return { expectedByLine, reservationIds }
}

export function invoiceSaleOrder(ctx: ServiceContext, orderId: string, input: SaleOrderInvoiceInput): { sale: SaleView; order: Record<string, unknown> } {
  assertPermission(ctx, 'sale.create')
  assertManage(ctx)
  const { idempotencyKey, ...payload } = input
  return withIdempotentOperation(
    ctx.db,
    { storeId: ctx.actor.storeId, key: idempotencyKey, operationType: 'sale_order.invoice', payload: { orderId, ...payload }, now: ctx.now() },
    () => {
      const db = ctx.db
      const storeId = ctx.actor.storeId
      const now = ctx.now()
      expireStaleReservations(ctx, { now })
      expireDueOrders(ctx, now)
      let order = loadOrder(db, storeId, orderId)
      order = reconcileOrderStatus(ctx, order, now)
      const computed = computeInvoicePricing(ctx, order, payload)
      if (computed.changes.length > 0) {
        throw conflict('ORDER_PRICE_CHANGED', 'Pricing or policy changed since this order was quoted; reprice the order or create a new order before invoicing', {
          orderId, changed: computed.changes, hint: 'POST /api/sale-orders/:id/reprice while no invoice is posted, then retry the invoice',
        })
      }
      const quote = computed.quote
      const totalPaise = Number((quote.totals as Record<string, any>).totalPaise ?? 0)
      const tenderTotal = payload.tenders.reduce((s, t) => s + Number(t.amountPaise), 0)
      if (computed.changes.length === 0 && tenderTotal !== totalPaise) {
        throw badRequest('TENDER_MISMATCH', 'Tender amounts must add up to the invoice total', { totalPaise, tendersTotalPaise: tenderTotal, shortfallPaise: Math.max(0, totalPaise - tenderTotal), excessPaise: Math.max(0, tenderTotal - totalPaise) })
      }
      const invoiceProducts = new Set(computed.lines.map((l) => l.orderLine.product_id))
      // Challan invoices consume ONLY that challan's protected delivery pins and must match its
      // exact FEFO lot slice. Direct invoices consume only order-level holds for undelivered qty
      // (buildInvoicePlan already caps them at undeliveredPaid/FreeBase).
      let reservationIds: string[]
      let expectedByLine: Map<string, Array<{ lotId: string; qtyBase: number }>> | null = null
      if (computed.challan) {
        const prep = prepareChallanDeliveryPins(ctx, computed.challan, computed.lines, now, businessDate(ctx))
        reservationIds = prep.reservationIds
        expectedByLine = prep.expectedByLine
      } else {
        reservationIds = activeOrderReservations(db, storeId, orderId).filter((r) => invoiceProducts.has(r.product_id)).map((r) => r.id)
      }
      const saleItems = computed.lines.map((l) => ({ ...l.item }))
      const saleKey = `so-sale:${orderId}:${idempotencyKey}`.slice(0, 200)
      const noteParts = [`Sale order ${order.order_no}`]
      if (computed.challan) noteParts.push(`challan ${computed.challan.challan_no}`)
      if (order.reference) noteParts.push(`ref ${order.reference}`)
      const salePayload = {
        idempotencyKey: saleKey,
        customerId: order.customer_id,
        ...(payload.prescriptionId ? { prescriptionId: payload.prescriptionId } : {}),
        ...(payload.shiftId ? { shiftId: payload.shiftId } : {}),
        reservationIds: reservationIds.length > 0 ? reservationIds : undefined,
        saleMode: 'wholesale',
        items: saleItems,
        tenders: payload.tenders,
        roundOff: payload.roundOff ?? false,
        notes: payload.notes ? payload.notes : noteParts.join(' · '),
      } as unknown as SaleRequest
      let posted: SaleView & { warnings?: Array<Record<string, unknown>> }
      try {
        posted = createSale(ctx, salePayload)
      } catch (error: any) {
        // Map sale-layer over-fulfilment / stock conflicts onto clear order-level codes where possible.
        if (error?.code === 'INSUFFICIENT_STOCK') {
          throw conflict('INSUFFICIENT_STOCK', error.message ?? 'Insufficient eligible saleable stock to invoice this order', { ...(error.details ?? {}), orderId })
        }
        throw error
      }
      const saleId = String(posted.sale.id)
      const saleLineRows = db.prepare('SELECT id, product_id, qty_units, qty_base, line_no FROM sale_lines WHERE sale_id = ? ORDER BY line_no ASC').all(saleId) as Array<{ id: string; product_id: string; qty_units: number; qty_base: number; line_no: number }>
      const saleByProduct = new Map(saleLineRows.map((r) => [r.product_id, r]))
      // Verify the posted sale consumed exactly the challan's expected lot slice (multi-lot, paid+free).
      // A mismatch rolls the whole transaction back (sale, stock, pins, links) with CHALLAN_LOT_MISMATCH.
      if (expectedByLine) {
        for (const line of computed.lines) {
          const sl = saleByProduct.get(line.orderLine.product_id)
          if (!sl) throw conflict('CHALLAN_LOT_MISMATCH', 'Posted invoice line could not be matched to the challan line product', { orderLineId: line.orderLine.id, productId: line.orderLine.product_id })
          const expected = expectedByLine.get(line.orderLine.id) ?? []
          const actualRows = db.prepare('SELECT lot_id, SUM(qty_base) AS q FROM sale_line_lots WHERE sale_line_id = ? GROUP BY lot_id').all(sl.id) as Array<{ lot_id: string; q: number }>
          const actualByLot = new Map(actualRows.map((r) => [r.lot_id, Number(r.q)]))
          const expectedByLot = new Map(expected.map((e) => [e.lotId, e.qtyBase]))
          const lotIds = new Set([...actualByLot.keys(), ...expectedByLot.keys()])
          const mismatch: Array<Record<string, unknown>> = []
          for (const lotId of lotIds) {
            const expQty = expectedByLot.get(lotId) ?? 0
            const actQty = actualByLot.get(lotId) ?? 0
            if (expQty !== actQty) mismatch.push({ lotId, expectedQtyBase: expQty, actualQtyBase: actQty })
          }
          if (mismatch.length > 0) {
            throw conflict('CHALLAN_LOT_MISMATCH', 'The invoice lot allocation does not match the delivery challan’s protected lots; nothing was posted', {
              challanId: computed.challan!.id, orderLineId: line.orderLine.id, productId: line.orderLine.product_id, expected: [...expectedByLot.entries()].map(([lotId, qtyBase]) => ({ lotId, qtyBase })), actual: [...actualByLot.entries()].map(([lotId, qtyBase]) => ({ lotId, qtyBase })), mismatch,
            })
          }
        }
      }
      db.prepare('INSERT INTO sale_order_sales(id, store_id, order_id, sale_id, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(newId(), storeId, orderId, saleId, ctx.actor.userId, now.toISOString())
      const insertLink = db.prepare(
        `INSERT INTO sale_order_sale_lines(id, store_id, order_id, order_line_id, sale_id, sale_line_id, challan_id, qty_units, free_qty_units, paid_qty_base, free_qty_base, qty_base, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      for (const line of computed.lines) {
        const sl = saleByProduct.get(line.orderLine.product_id)
        if (!sl) throw conflict('ORDER_LINE_LINK_FAILED', 'Posted invoice line could not be linked to the order line', { orderLineId: line.orderLine.id, saleId })
        insertLink.run(newId(), storeId, orderId, line.orderLine.id, saleId, sl.id, computed.challan?.id ?? null, line.qtyUnits, line.freeQtyUnits, line.paidBase, line.freeBase, line.totalBase, now.toISOString())
      }
      let updated = loadOrder(db, storeId, orderId)
      updated = reconcileOrderStatus(ctx, updated, now)
      db.prepare('UPDATE sale_orders SET updated_by = ?, updated_at = ? WHERE id = ? AND store_id = ?').run(ctx.actor.userId, now.toISOString(), orderId, storeId)
      writeAudit(db, {
        storeId, actorUserId: ctx.actor.userId, action: 'sale_order.invoiced', entityType: 'sale_order', entityId: orderId,
        after: { saleId, invoiceNo: posted.sale.invoice_no, invoiceTotalPaise: totalPaise, status: updated.status, challanId: computed.challan?.id ?? null, challanNo: computed.challan?.challan_no ?? null, lines: computed.lines.map((l) => ({ orderLineId: l.orderLine.id, productId: l.orderLine.product_id, qtyUnits: l.qtyUnits, freeQtyUnits: l.freeQtyUnits, paidQtyBase: l.paidBase, freeQtyBase: l.freeBase })) },
        metadata: { saleId, invoiceNo: posted.sale.invoice_no, reservationIds },
        now,
      })
      if (updated.status === 'completed') {
        writeAudit(db, { storeId, actorUserId: ctx.actor.userId, action: 'sale_order.completed', entityType: 'sale_order', entityId: orderId, after: { saleId, invoiceNo: posted.sale.invoice_no, totalOrderedBase: updated.status === 'completed' ? computeProgress(db, storeId, orderId).lines.reduce((s, p) => s + p.orderedPaidBase + p.orderedFreeBase, 0) : null }, now })
      }
      return { sale: posted, order: buildOrderView(ctx, updated) }
    },
  )
}

// ──────────────────────────────── Queue reads ────────────────────────────────────────────────

export interface SaleOrderListQuery {
  q?: string | null
  status?: string | null
  customerId?: string | null
  from?: string | null
  to?: string | null
  limit?: unknown
  offset?: unknown
}

export function listSaleOrders(ctx: ServiceContext, query: SaleOrderListQuery = {}): { items: Array<Record<string, unknown>>; total: number; limit: number; offset: number } {
  assertPermission(ctx, 'catalog.read')
  return withImmediate(ctx.db, () => {
    const db = ctx.db
    const storeId = ctx.actor.storeId
    const now = ctx.now()
    expireStaleReservations(ctx, { now })
    expireDueOrders(ctx, now)
    const { limit, offset } = pagination(query as Record<string, unknown>, { limit: 50, max: 200 })
    const where: string[] = ['store_id = ?']
    const params: unknown[] = [storeId]
    const q = cleanText(query.q, 80)
    if (q) {
      where.push("(order_no LIKE ? ESCAPE '\\' OR reference LIKE ? ESCAPE '\\' OR source_reference LIKE ? ESCAPE '\\' OR customer_snapshot_json LIKE ? ESCAPE '\\')")
      const like = `%${q.replace(/[%_]/g, (m) => `\\${m}`)}%`
      params.push(like, like, like, like)
    }
    if (query.status) {
      const statuses = String(query.status).split(',').map((s) => s.trim()).filter((s) => (SALE_ORDER_STATUSES as readonly string[]).includes(s))
      if (statuses.length === 0) throw badRequest('VALIDATION_ERROR', `status must be one of: ${SALE_ORDER_STATUSES.join(', ')}`)
      where.push(`status IN (${statuses.map(() => '?').join(',')})`)
      params.push(...statuses)
    }
    if (query.customerId) { where.push('customer_id = ?'); params.push(query.customerId) }
    if (query.from) {
      if (!isIsoDate(query.from)) throw badRequest('INVALID_DATE', 'from must be an ISO date (YYYY-MM-DD)')
      where.push('requested_date >= ?'); params.push(query.from)
    }
    if (query.to) {
      if (!isIsoDate(query.to)) throw badRequest('INVALID_DATE', 'to must be an ISO date (YYYY-MM-DD)')
      where.push('requested_date <= ?'); params.push(query.to)
    }
    const sqlWhere = where.join(' AND ')
    const total = Number((db.prepare(`SELECT COUNT(*) AS c FROM sale_orders WHERE ${sqlWhere}`).get(...(params as never[])) as { c: number }).c)
    const rows = db.prepare(`SELECT * FROM sale_orders WHERE ${sqlWhere} ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`).all(...(params as never[]), limit, offset) as unknown as OrderRow[]
    // Reconcile posted-invoice links for orders that may have been voided/returned since last read.
    const items = rows.map((row) => {
      const reconciled = reconcileOrderStatus(ctx, row, now)
      return mapOrderSummary(db, reconciled)
    })
    return { items, total, limit, offset }
  })
}

export interface DeliveryChallanListQuery {
  q?: string | null
  status?: string | null
  orderId?: string | null
  from?: string | null
  to?: string | null
  limit?: unknown
  offset?: unknown
}

export function listDeliveryChallans(ctx: ServiceContext, query: DeliveryChallanListQuery = {}): { items: Array<Record<string, unknown>>; total: number; limit: number; offset: number } {
  assertPermission(ctx, 'catalog.read')
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const { limit, offset } = pagination(query as Record<string, unknown>, { limit: 50, max: 200 })
  const where: string[] = ['dc.store_id = ?']
  const params: unknown[] = [storeId]
  const q = cleanText(query.q, 80)
  if (q) {
    where.push("(dc.challan_no LIKE ? ESCAPE '\\' OR dc.customer_snapshot_json LIKE ? ESCAPE '\\' OR so.order_no LIKE ? ESCAPE '\\' OR so.reference LIKE ? ESCAPE '\\')")
    const like = `%${q.replace(/[%_]/g, (m) => `\\${m}`)}%`
    params.push(like, like, like, like)
  }
  if (query.status) {
    if (!['issued', 'cancelled'].includes(query.status)) throw badRequest('VALIDATION_ERROR', 'status must be issued or cancelled')
    where.push('dc.status = ?'); params.push(query.status)
  }
  if (query.orderId) { where.push('dc.order_id = ?'); params.push(query.orderId) }
  if (query.from) { if (!isIsoDate(query.from)) throw badRequest('INVALID_DATE', 'from must be an ISO date'); where.push('dc.business_date >= ?'); params.push(query.from) }
  if (query.to) { if (!isIsoDate(query.to)) throw badRequest('INVALID_DATE', 'to must be an ISO date'); where.push('dc.business_date <= ?'); params.push(query.to) }
  const sqlWhere = where.join(' AND ')
  const total = Number((db.prepare(`SELECT COUNT(*) AS c FROM delivery_challans dc JOIN sale_orders so ON so.id = dc.order_id WHERE ${sqlWhere}`).get(...(params as never[])) as { c: number }).c)
  const rows = db
    .prepare(`SELECT dc.*, so.order_no AS order_no FROM delivery_challans dc JOIN sale_orders so ON so.id = dc.order_id WHERE ${sqlWhere} ORDER BY dc.issued_at DESC, dc.rowid DESC LIMIT ? OFFSET ?`)
    .all(...(params as never[]), limit, offset) as unknown as Array<ChallanRow & { order_no: string }>
  const items = rows.map((row) => {
    const summary = summaryForChallan(ctx, row)
    const customer = fromJson<Record<string, unknown>>(row.customer_snapshot_json, {})
    return {
      id: row.id,
      challanNo: row.challan_no,
      status: row.status,
      orderId: row.order_id,
      orderNo: row.order_no,
      customerId: row.customer_id,
      customerName: String(customer.name ?? ''),
      businessDate: row.business_date,
      issuedAt: row.issued_at,
      deliveryType: row.delivery_type,
      receivedBy: row.received_by,
      ...summary,
      isTaxInvoice: false,
      documentLabel: 'DELIVERY CHALLAN — NOT A TAX INVOICE',
    }
  })
  return { items, total, limit, offset }
}

/** Print helper: standalone delivery-challan status/order reference lookup (no permission checks; print layer enforces). */
export function getChallanForPrint(ctx: ServiceContext, challanId: string): Record<string, unknown> {
  return buildChallanView(ctx, loadChallanRow(ctx.db, ctx.actor.storeId, challanId))
}
