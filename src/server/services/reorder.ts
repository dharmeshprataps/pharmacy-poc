/**
 * Reorder operations: shortage book (ORD-01), explainable reorder proposals
 * (ORD-02) and supplier purchase orders (ORD-03/ORD-04).
 *
 * Reorder formula (documented contract, ORD-02):
 *   window                = last 30 calendar days ending on the store business date (inclusive)
 *   netDemandBase         = posted sale base units in window - sale-return base units in window
 *   avgDaily              = netDemandBase / 30
 *   demandDuringLeadBase  = ceil(netDemandBase * supplier.lead_time_days / 30)   [exact integer math]
 *   reorderPoint          = demandDuringLeadBase + stock_policies.safety_stock_base
 *   target                = max(stock_policies.target_stock_base, reorderPoint)
 *   onHand                = SUM(saleable state) for lots that are not expired and not under an active recall
 *   reserved              = active reservations for the product (already removed from saleable by the
 *                           state ledger, so it is *reported* but NOT subtracted again)
 *   inbound               = pending qty (ordered - received) on placed/partial purchase orders only
 *   position              = onHand + inbound
 *   rawRecommendedBase    = max(0, target - position)
 *   recommendedBase       = rawRecommendedBase rounded UP to the default purchase-unit pack multiple
 *   shortageQty           = open shortages (unmet demand, not yet on order). Shown separately and never
 *                           added to `recommendedBase`; `recommendedWithShortageBase` is an explicit,
 *                           optional demand signal that adds only open shortages (ordered shortages are
 *                           already represented by confirmed inbound).
 *
 * Proposals are read-only and never create stock, reservations or orders. The owner edits quantities
 * and reasons explicitly when creating a purchase order.
 */
import type { Db } from '../db'
import { fromJson, newId, pagination, toJson } from '../db'
import type { ServiceContext } from '../context'
import { assertPermission, businessDate, nowIso } from '../context'
import { badRequest, conflict, forbidden, notFound } from '../../shared/errors'
import { addDays, isIsoDate } from '../../shared/dates'
import { divRound, microsToPaise } from '../../shared/money'
import type { Permission } from '../../shared/permissions'
import { writeAudit } from '../audit'
import { enqueueOutboxOperation, cancelOutboxForSource } from './outbox-enqueue'
import { getProduct, getProductUnits } from './inventory-core'

export const REORDER_WINDOW_DAYS = 30

/** True when the actor holds at least one of the supplied permissions. */
export function hasAnyPermission(ctx: Pick<ServiceContext, 'actor'>, permissions: readonly Permission[]): boolean {
  return permissions.some((permission) => ctx.actor.permissions.has(permission))
}

/** Service-boundary permission check for endpoints that accept one of several permissions. */
export function assertAnyPermission(ctx: Pick<ServiceContext, 'actor'>, permissions: readonly Permission[]): void {
  if (!hasAnyPermission(ctx, permissions)) {
    throw forbidden(`Missing permission: one of ${permissions.join(', ')}`, { permissions: [...permissions] })
  }
}

/** Escape a value for CSV output (RFC 4180 style). */
export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return ''
  const text = typeof value === 'string' ? value : String(value)
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

export function csvRow(values: unknown[]): string {
  return values.map(csvCell).join(',')
}

/**
 * Allocate the next sequential document number for a store (ORDER-0001, SR-0001 ...).
 * Must run inside the caller's `BEGIN IMMEDIATE` transaction. The counter is kept in
 * store_settings and reconciled against existing rows so manual imports cannot cause a
 * duplicate; the unique index on the document table is the final backstop.
 */
export function allocateSequence(
  db: Db,
  storeId: string,
  options: { settingKey: string; table: string; column: string; prefix: string; pad?: number; now: Date },
): { no: string; seq: number } {
  const pad = options.pad ?? 4
  const existing = db.prepare(`SELECT ${options.column} AS no FROM ${options.table} WHERE store_id = ?`).all(storeId) as Array<{ no: string }>
  let max = 0
  const pattern = new RegExp(`^${options.prefix}-(\\d+)$`)
  for (const row of existing) {
    const match = pattern.exec(row.no)
    if (match) max = Math.max(max, Number(match[1]))
  }
  const setting = db
    .prepare('SELECT value_json FROM store_settings WHERE store_id = ? AND key = ?')
    .get(storeId, options.settingKey) as { value_json: string } | undefined
  const settingSeq = setting ? Number(fromJson<number>(setting.value_json, 0)) : 0
  let next = Math.max(max, Number.isFinite(settingSeq) ? settingSeq : 0) + 1
  let no = `${options.prefix}-${String(next).padStart(pad, '0')}`
  while (db.prepare(`SELECT 1 AS ok FROM ${options.table} WHERE store_id = ? AND ${options.column} = ?`).get(storeId, no)) {
    next += 1
    no = `${options.prefix}-${String(next).padStart(pad, '0')}`
  }
  db.prepare(
    `INSERT INTO store_settings(store_id, key, value_json, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(store_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
  ).run(storeId, options.settingKey, toJson(next), options.now.toISOString())
  return { no, seq: next }
}

// ---------------------------------------------------------------------------
// Pure reorder formula
// ---------------------------------------------------------------------------

export interface ReorderFormulaInput {
  /** Default purchase-unit pack multiple (base units per order pack); 1 = base units. */
  packMultiple: number
  /** Net demand over the window: posted sale base units minus sale-return base units. */
  netDemandBase: number
  windowDays?: number
  leadTimeDays: number
  safetyStockBase: number
  targetStockBase: number
  /** Eligible saleable on hand (excludes expired, recalled and quarantined stock). */
  onHand: number
  /** Confirmed inbound from placed/partial purchase orders (ordered minus received). */
  inbound: number
  /** Active reservation quantity, informational only (already outside saleable). */
  reserved?: number
  /** Open shortage quantity (unmet demand not yet on order). */
  shortageQty?: number
  /** Ordered shortage quantity (already covered by inbound; informational). */
  orderedShortageQty?: number
  lastUnitCostPaise?: number
  supplierId?: string | null
}

export type ReorderAction = 'order' | 'review' | 'ok'

export interface ReorderFormulaResult {
  windowDays: number
  netDemandBase: number
  avgDaily: number
  leadTimeDays: number
  demandDuringLeadBase: number
  safetyStock: number
  reorderPoint: number
  target: number
  onHand: number
  reserved: number
  inbound: number
  position: number
  rawRecommendedBase: number
  packMultiple: number
  recommendedBase: number
  shortageQty: number
  orderedShortageQty: number
  recommendedWithShortageBase: number
  lastUnitCostPaise: number
  estimatedCostPaise: number
  supplierId: string | null
  action: ReorderAction
  reasons: string[]
}

function ceilDiv(numerator: number, denominator: number): number {
  if (numerator <= 0) return 0
  return Number((BigInt(numerator) + BigInt(denominator) - 1n) / BigInt(denominator))
}

function roundUpToMultiple(value: number, multiple: number): number {
  if (value <= 0) return 0
  return ceilDiv(value, multiple) * multiple
}

export function computeReorderFormula(input: ReorderFormulaInput): ReorderFormulaResult {
  const windowDays = input.windowDays ?? REORDER_WINDOW_DAYS
  if (!Number.isInteger(windowDays) || windowDays <= 0) throw new RangeError('windowDays must be a positive integer')
  const packMultiple = Number.isInteger(input.packMultiple) && input.packMultiple > 0 ? input.packMultiple : 1
  // A negative net demand (returns of earlier sales) is clamped to zero demand.
  const netDemandBase = Math.max(0, Math.trunc(input.netDemandBase))
  const leadTimeDays = Math.max(0, Math.trunc(input.leadTimeDays))
  const safetyStock = Math.max(0, Math.trunc(input.safetyStockBase))
  const targetStockBase = Math.max(0, Math.trunc(input.targetStockBase))
  const onHand = Math.max(0, Math.trunc(input.onHand))
  const inbound = Math.max(0, Math.trunc(input.inbound))
  const reserved = Math.max(0, Math.trunc(input.reserved ?? 0))
  const shortageQty = Math.max(0, Math.trunc(input.shortageQty ?? 0))
  const orderedShortageQty = Math.max(0, Math.trunc(input.orderedShortageQty ?? 0))
  const lastUnitCostPaise = Math.max(0, Math.trunc(input.lastUnitCostPaise ?? 0))

  const demandDuringLeadBase = ceilDiv(netDemandBase * leadTimeDays, windowDays)
  const reorderPoint = demandDuringLeadBase + safetyStock
  const target = Math.max(targetStockBase, reorderPoint)
  // Reserved stock is already excluded from the saleable bucket by the state ledger.
  const position = onHand + inbound
  const rawRecommendedBase = Math.max(0, target - position)
  const recommendedBase = roundUpToMultiple(rawRecommendedBase, packMultiple)
  const recommendedWithShortageBase = roundUpToMultiple(Math.max(0, target - position + shortageQty), packMultiple)

  const action: ReorderAction = recommendedBase > 0 ? 'order' : shortageQty > 0 ? 'review' : 'ok'
  const reasons: string[] = []
  if (position < reorderPoint) reasons.push('below_reorder_point')
  else if (position < target) reasons.push('below_target')
  else reasons.push('at_or_above_target')
  if (shortageQty > 0) reasons.push('open_shortage_demand')
  if (orderedShortageQty > 0) reasons.push('ordered_shortage_inbound')
  if (recommendedBase > rawRecommendedBase) reasons.push('pack_multiple_rounding')
  if (recommendedBase === 0 && shortageQty > 0) reasons.push('shortage_not_added_to_recommendation')

  return {
    windowDays,
    netDemandBase,
    avgDaily: Math.round((netDemandBase / windowDays) * 1_000_000) / 1_000_000,
    leadTimeDays,
    demandDuringLeadBase,
    safetyStock,
    reorderPoint,
    target,
    onHand,
    reserved,
    inbound,
    position,
    rawRecommendedBase,
    packMultiple,
    recommendedBase,
    shortageQty,
    orderedShortageQty,
    recommendedWithShortageBase,
    lastUnitCostPaise,
    estimatedCostPaise: recommendedBase * lastUnitCostPaise,
    supplierId: input.supplierId ?? null,
    action,
    reasons,
  }
}

// ---------------------------------------------------------------------------
// Reorder proposals (ORD-02)
// ---------------------------------------------------------------------------

interface ProposalProductRow {
  id: string
  sku_code: string
  name: string
  brand: string | null
  pack_size_base: number
  base_unit_label: string
  status: string
  min_stock_base: number | null
  target_stock_base: number | null
  safety_stock_base: number | null
  default_supplier_id: string | null
}

interface SupplierLookupRow {
  id: string
  name: string
  lead_time_days: number
  return_window_days: number
  return_terms_verified: number
  active: number
}

export interface ReorderProposalFilters {
  productId?: string
  action?: string
  search?: string
  includeArchived?: boolean
  limit?: number
  offset?: number
}

export interface ReorderProposal extends ReorderFormulaResult {
  productId: string
  skuCode: string
  productName: string
  brand: string | null
  baseUnitLabel: string
  packSizeBase: number
  purchaseUnitCode: string
  supplierName: string | null
  supplierActive: boolean | null
  minStockBase: number
  policyTargetStockBase: number
  soldBase: number
  returnedBase: number
}

export interface ReorderProposalResponse {
  generatedAt: string
  businessDate: string
  windowDays: number
  windowStart: string
  formula: Record<string, string>
  filters: { productId: string | null; action: string | null; search: string | null }
  total: number
  count: number
  items: ReorderProposal[]
  totals: { orderItems: number; reviewItems: number; okItems: number; estimatedCostPaise: number; recommendedBase: number }
}

const FORMULA_DOC: Record<string, string> = {
  window: 'Last 30 calendar days ending on the store business date, inclusive.',
  netDemandBase: 'Posted sale base units in the window minus sale-return base units dated in the window.',
  avgDaily: 'netDemandBase / 30 (rounded to 6 decimal places for display only).',
  demandDuringLeadBase: 'ceil(netDemandBase * leadTimeDays / 30) using exact integer arithmetic.',
  reorderPoint: 'demandDuringLeadBase + safetyStock.',
  target: 'max(policy targetStockBase, reorderPoint).',
  onHand: 'SUM of saleable ledger state for lots not expired and not under an active recall.',
  reserved: 'Active reservations for the product; reported but NOT subtracted again because saleable already excludes reserved units.',
  inbound: 'Pending quantity (ordered - received) on placed/partial purchase orders; drafts and cancelled orders are excluded.',
  position: 'onHand + inbound.',
  recommendedBase: 'max(0, target - position) rounded UP to the default purchase-unit pack multiple.',
  shortageQty: 'Open (unmet, not yet ordered) shortage demand; shown separately and never added to recommendedBase.',
  recommendedWithShortageBase: 'Optional demand signal: max(0, target - position + open shortageQty) rounded up to the pack multiple.',
  estimatedCostPaise: 'recommendedBase * last known landed unit cost per base unit.',
}

function mapProposalProduct(row: ProposalProductRow): { productId: string; skuCode: string; productName: string; brand: string | null; baseUnitLabel: string; packSizeBase: number } {
  return {
    productId: row.id,
    skuCode: row.sku_code,
    productName: row.name,
    brand: row.brand,
    baseUnitLabel: row.base_unit_label,
    packSizeBase: row.pack_size_base,
  }
}

export function listReorderProposals(ctx: ServiceContext, filters: ReorderProposalFilters = {}): ReorderProposalResponse {
  assertAnyPermission(ctx, ['reorder.manage', 'report.inventory'])
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const bd = businessDate(ctx)
  const windowDays = REORDER_WINDOW_DAYS
  const windowStart = addDays(bd, -(windowDays - 1))
  if (filters.action && !['order', 'review', 'ok'].includes(filters.action)) {
    throw badRequest('INVALID_ACTION_FILTER', 'action must be one of order, review, ok')
  }

  const productWhere: string[] = ['p.store_id = ?']
  const productParams: unknown[] = [storeId]
  if (filters.productId) {
    productWhere.push('p.id = ?')
    productParams.push(filters.productId)
  }
  if (!filters.includeArchived) productWhere.push("p.status = 'active'")
  if (filters.search) {
    productWhere.push('(p.name LIKE ? OR p.sku_code LIKE ? OR COALESCE(p.brand, \'\') LIKE ?)')
    const like = `%${filters.search}%`
    productParams.push(like, like, like)
  }
  const products = db
    .prepare(
      `SELECT p.id, p.sku_code, p.name, p.brand, p.pack_size_base, p.base_unit_label, p.status,
              sp.min_stock_base, sp.target_stock_base, sp.safety_stock_base, sp.default_supplier_id
       FROM products p
       LEFT JOIN stock_policies sp ON sp.product_id = p.id AND sp.store_id = p.store_id
       WHERE ${productWhere.join(' AND ')}
       ORDER BY p.name COLLATE NOCASE, p.sku_code`,
    )
    .all(...(productParams as never[])) as unknown as ProposalProductRow[]
  if (filters.productId && products.length === 0) throw notFound('Product')

  const demandRows = db
    .prepare(
      `SELECT sl.product_id AS product_id, COALESCE(SUM(sl.qty_base), 0) AS qty
       FROM sale_lines sl JOIN sales s ON s.id = sl.sale_id
       WHERE s.store_id = ? AND s.status = 'posted' AND s.business_date >= ? AND s.business_date <= ?
       GROUP BY sl.product_id`,
    )
    .all(storeId, windowStart, bd) as Array<{ product_id: string; qty: number }>
  const soldByProduct = new Map(demandRows.map((r) => [r.product_id, Number(r.qty)]))

  const returnRows = db
    .prepare(
      `SELECT srl.product_id AS product_id, COALESCE(SUM(srl.qty_base), 0) AS qty
       FROM sale_return_lines srl
       JOIN sale_returns sr ON sr.id = srl.return_id
       JOIN sales s ON s.id = sr.sale_id
       WHERE s.store_id = ? AND s.status = 'posted' AND sr.business_date >= ? AND sr.business_date <= ?
       GROUP BY srl.product_id`,
    )
    .all(storeId, windowStart, bd) as Array<{ product_id: string; qty: number }>
  const returnedByProduct = new Map(returnRows.map((r) => [r.product_id, Number(r.qty)]))

  const onHandRows = db
    .prepare(
      `SELECT m.product_id AS product_id, COALESCE(SUM(m.qty_delta), 0) AS qty
       FROM stock_movements m JOIN lots l ON l.id = m.lot_id
       WHERE m.store_id = ? AND m.state = 'saleable' AND l.expiry_date >= ?
         AND NOT EXISTS (
           SELECT 1 FROM recalls r WHERE r.store_id = m.store_id AND r.product_id = m.product_id AND r.batch_no = l.batch_no AND r.status = 'active'
         )
       GROUP BY m.product_id`,
    )
    .all(storeId, bd) as Array<{ product_id: string; qty: number }>
  const onHandByProduct = new Map(onHandRows.map((r) => [r.product_id, Number(r.qty)]))

  const reservedRows = db
    .prepare("SELECT product_id, COALESCE(SUM(qty_base), 0) AS qty FROM reservations WHERE store_id = ? AND status = 'active' GROUP BY product_id")
    .all(storeId) as Array<{ product_id: string; qty: number }>
  const reservedByProduct = new Map(reservedRows.map((r) => [r.product_id, Number(r.qty)]))

  const inboundRows = db
    .prepare(
      `SELECT pol.product_id AS product_id,
              COALESCE(SUM(CASE WHEN pol.qty_base > pol.received_base_qty THEN pol.qty_base - pol.received_base_qty ELSE 0 END), 0) AS qty
       FROM purchase_order_lines pol JOIN purchase_orders po ON po.id = pol.order_id
       WHERE po.store_id = ? AND po.status IN ('placed', 'partial')
       GROUP BY pol.product_id`,
    )
    .all(storeId) as Array<{ product_id: string; qty: number }>
  const inboundByProduct = new Map(inboundRows.map((r) => [r.product_id, Number(r.qty)]))

  const shortageRows = db
    .prepare("SELECT product_id, status, COALESCE(SUM(qty_base), 0) AS qty FROM shortages WHERE store_id = ? AND status IN ('open', 'ordered') GROUP BY product_id, status")
    .all(storeId) as Array<{ product_id: string; status: string; qty: number }>
  const openShortageByProduct = new Map<string, number>()
  const orderedShortageByProduct = new Map<string, number>()
  for (const row of shortageRows) {
    if (row.status === 'open') openShortageByProduct.set(row.product_id, Number(row.qty))
    if (row.status === 'ordered') orderedShortageByProduct.set(row.product_id, Number(row.qty))
  }

  // Last received lot per product: source of fallback supplier and last landed cost.
  const lotRows = db
    .prepare('SELECT product_id, supplier_id, landed_cost_micros FROM lots WHERE store_id = ? ORDER BY created_at DESC, id DESC')
    .all(storeId) as Array<{ product_id: string; supplier_id: string | null; landed_cost_micros: number }>
  const lastLotByProduct = new Map<string, { supplierId: string | null; landedCostMicros: number }>()
  for (const lot of lotRows) {
    if (!lastLotByProduct.has(lot.product_id)) lastLotByProduct.set(lot.product_id, { supplierId: lot.supplier_id, landedCostMicros: Number(lot.landed_cost_micros) })
  }

  const unitRows = db
    .prepare(
      `SELECT pu.product_id, pu.code, pu.factor_to_base, pu.is_default_purchase, pu.can_purchase
       FROM product_units pu JOIN products p ON p.id = pu.product_id WHERE p.store_id = ?`,
    )
    .all(storeId) as Array<{ product_id: string; code: string; factor_to_base: number; is_default_purchase: number; can_purchase: number }>
  const purchaseUnitByProduct = new Map<string, { code: string; factor: number; isDefault: boolean }>()
  for (const unit of unitRows) {
    if (!unit.can_purchase) continue
    const current = purchaseUnitByProduct.get(unit.product_id)
    const isDefault = unit.is_default_purchase === 1
    // Prefer the marked default purchase unit; otherwise the first purchasable unit (base fallback).
    if (!current || (isDefault && !current.isDefault)) {
      purchaseUnitByProduct.set(unit.product_id, { code: unit.code, factor: Number(unit.factor_to_base), isDefault })
    }
  }

  const supplierRows = db
    .prepare('SELECT id, name, lead_time_days, return_window_days, return_terms_verified, active FROM suppliers WHERE store_id = ?')
    .all(storeId) as unknown as SupplierLookupRow[]
  const supplierById = new Map(supplierRows.map((s) => [s.id, s]))

  const mappingRows = db
    .prepare('SELECT product_id, supplier_id FROM supplier_products WHERE store_id = ? ORDER BY created_at, id')
    .all(storeId) as Array<{ product_id: string; supplier_id: string }>
  const mappedSupplierByProduct = new Map<string, string>()
  for (const row of mappingRows) if (!mappedSupplierByProduct.has(row.product_id)) mappedSupplierByProduct.set(row.product_id, row.supplier_id)

  const items: ReorderProposal[] = []
  for (const product of products) {
    const soldBase = soldByProduct.get(product.id) ?? 0
    const returnedBase = returnedByProduct.get(product.id) ?? 0
    const netDemandBase = soldBase - returnedBase
    const lastLot = lastLotByProduct.get(product.id)
    const supplierId = product.default_supplier_id ?? lastLot?.supplierId ?? mappedSupplierByProduct.get(product.id) ?? null
    const supplier = supplierId ? supplierById.get(supplierId) : undefined
    const unit = purchaseUnitByProduct.get(product.id) ?? { code: 'unit', factor: 1 }
    const lastUnitCostPaise = lastLot ? microsToPaise(lastLot.landedCostMicros) : 0
    const formula = computeReorderFormula({
      packMultiple: unit.factor,
      netDemandBase,
      windowDays,
      leadTimeDays: supplier?.lead_time_days ?? 0,
      safetyStockBase: product.safety_stock_base ?? 0,
      targetStockBase: product.target_stock_base ?? 0,
      onHand: onHandByProduct.get(product.id) ?? 0,
      inbound: inboundByProduct.get(product.id) ?? 0,
      reserved: reservedByProduct.get(product.id) ?? 0,
      shortageQty: openShortageByProduct.get(product.id) ?? 0,
      orderedShortageQty: orderedShortageByProduct.get(product.id) ?? 0,
      lastUnitCostPaise,
      supplierId,
    })
    if (filters.action && formula.action !== filters.action) continue
    items.push({
      ...mapProposalProduct(product),
      ...formula,
      purchaseUnitCode: unit.code,
      supplierName: supplier?.name ?? null,
      supplierActive: supplier ? supplier.active === 1 : null,
      minStockBase: product.min_stock_base ?? 0,
      policyTargetStockBase: product.target_stock_base ?? 0,
      soldBase,
      returnedBase,
    })
  }

  const rank: Record<ReorderAction, number> = { order: 0, review: 1, ok: 2 }
  items.sort((a, b) => rank[a.action] - rank[b.action] || a.productName.localeCompare(b.productName) || a.skuCode.localeCompare(b.skuCode))

  const limit = Math.min(Math.max(filters.limit ?? 100, 1), 200)
  const offset = Math.max(filters.offset ?? 0, 0)
  const page = items.slice(offset, offset + limit)
  return {
    generatedAt: nowIso(ctx),
    businessDate: bd,
    windowDays,
    windowStart,
    formula: FORMULA_DOC,
    filters: { productId: filters.productId ?? null, action: filters.action ?? null, search: filters.search ?? null },
    total: items.length,
    count: page.length,
    items: page,
    totals: {
      orderItems: items.filter((i) => i.action === 'order').length,
      reviewItems: items.filter((i) => i.action === 'review').length,
      okItems: items.filter((i) => i.action === 'ok').length,
      estimatedCostPaise: items.reduce((sum, i) => sum + i.estimatedCostPaise, 0),
      recommendedBase: items.reduce((sum, i) => sum + i.recommendedBase, 0),
    },
  }
}

// ---------------------------------------------------------------------------
// Shortage book (ORD-01)
// ---------------------------------------------------------------------------

interface ShortageJoinRow {
  id: string
  store_id: string
  product_id: string
  qty_base: number
  reason: string | null
  source: string
  customer_request_id: string | null
  status: 'open' | 'ordered' | 'fulfilled' | 'cancelled'
  notes: string | null
  created_by: string
  created_at: string
  updated_at: string
  product_name: string
  sku_code: string
  base_unit_label: string
  request_status: string | null
  customer_name: string | null
  customer_phone: string | null
}

export interface ShortageView {
  id: string
  productId: string
  productName: string
  skuCode: string
  baseUnitLabel: string
  qtyBase: number
  reason: string | null
  source: string
  customerRequestId: string | null
  customerRequestStatus: string | null
  customerName: string | null
  customerPhone: string | null
  status: string
  notes: string | null
  createdBy: string
  createdAt: string
  updatedAt: string
}

const SHORTAGE_SELECT = `
  SELECT s.*, p.name AS product_name, p.sku_code AS sku_code, p.base_unit_label AS base_unit_label,
         cr.status AS request_status, cr.customer_name AS customer_name, cr.customer_phone AS customer_phone
  FROM shortages s
  JOIN products p ON p.id = s.product_id
  LEFT JOIN customer_requests cr ON cr.id = s.customer_request_id
`

function mapShortage(row: ShortageJoinRow): ShortageView {
  return {
    id: row.id,
    productId: row.product_id,
    productName: row.product_name,
    skuCode: row.sku_code,
    baseUnitLabel: row.base_unit_label,
    qtyBase: Number(row.qty_base),
    reason: row.reason,
    source: row.source,
    customerRequestId: row.customer_request_id,
    customerRequestStatus: row.request_status,
    customerName: row.customer_name,
    customerPhone: row.customer_phone,
    status: row.status,
    notes: row.notes,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export function getShortageRow(db: Db, storeId: string, id: string): ShortageJoinRow {
  const row = db.prepare(`${SHORTAGE_SELECT} WHERE s.store_id = ? AND s.id = ?`).get(storeId, id) as ShortageJoinRow | undefined
  if (!row) throw notFound('Shortage')
  return row
}

export function getShortage(ctx: ServiceContext, id: string): ShortageView {
  assertAnyPermission(ctx, ['shortage.manage', 'reorder.manage', 'inventory.read', 'report.inventory'])
  return mapShortage(getShortageRow(ctx.db, ctx.actor.storeId, id))
}

export interface ShortageFilters {
  status?: string
  productId?: string
  customerRequestId?: string
  limit?: number
  offset?: number
}

export interface ShortageSummaryRow {
  productId: string
  productName: string
  skuCode: string
  baseUnitLabel: string
  qtyBase: number
  openQty: number
  orderedQty: number
  fulfilledQty: number
  cancelledQty: number
  activeQty: number
  requestCount: number
  customerRequestIds: string[]
  sources: Array<{
    id: string
    qtyBase: number
    status: string
    source: string
    reason: string | null
    customerRequestId: string | null
    createdAt: string
  }>
}

export function listShortages(
  ctx: ServiceContext,
  filters: ShortageFilters = {},
): { items: ShortageView[]; total: number; summary: ShortageSummaryRow[] } {
  assertAnyPermission(ctx, ['shortage.manage', 'reorder.manage', 'inventory.read', 'report.inventory'])
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const where: string[] = ['s.store_id = ?']
  const params: unknown[] = [storeId]
  if (filters.status) {
    if (!['open', 'ordered', 'fulfilled', 'cancelled'].includes(filters.status)) throw badRequest('INVALID_STATUS_FILTER', 'Unknown shortage status filter')
    where.push('s.status = ?')
    params.push(filters.status)
  }
  if (filters.productId) {
    where.push('s.product_id = ?')
    params.push(filters.productId)
  }
  if (filters.customerRequestId) {
    where.push('s.customer_request_id = ?')
    params.push(filters.customerRequestId)
  }
  const whereSql = where.join(' AND ')
  const allRows = db
    .prepare(`${SHORTAGE_SELECT} WHERE ${whereSql} ORDER BY s.created_at ASC, s.id ASC`)
    .all(...(params as never[])) as unknown as ShortageJoinRow[]
  const total = allRows.length
  const limit = Math.min(Math.max(filters.limit ?? 100, 1), 200)
  const offset = Math.max(filters.offset ?? 0, 0)
  const items = allRows.slice(offset, offset + limit).map(mapShortage)

  // Aggregate by product while retaining every source row (request links, date, reason, status).
  const grouped = new Map<string, ShortageSummaryRow>()
  for (const row of allRows) {
    let entry = grouped.get(row.product_id)
    if (!entry) {
      entry = {
        productId: row.product_id,
        productName: row.product_name,
        skuCode: row.sku_code,
        baseUnitLabel: row.base_unit_label,
        qtyBase: 0,
        openQty: 0,
        orderedQty: 0,
        fulfilledQty: 0,
        cancelledQty: 0,
        activeQty: 0,
        requestCount: 0,
        customerRequestIds: [],
        sources: [],
      }
      grouped.set(row.product_id, entry)
    }
    const qty = Number(row.qty_base)
    entry.qtyBase += qty
    if (row.status === 'open') entry.openQty += qty
    if (row.status === 'ordered') entry.orderedQty += qty
    if (row.status === 'fulfilled') entry.fulfilledQty += qty
    if (row.status === 'cancelled') entry.cancelledQty += qty
    entry.requestCount += 1
    if (row.customer_request_id && !entry.customerRequestIds.includes(row.customer_request_id)) entry.customerRequestIds.push(row.customer_request_id)
    entry.sources.push({
      id: row.id,
      qtyBase: qty,
      status: row.status,
      source: row.source,
      reason: row.reason,
      customerRequestId: row.customer_request_id,
      createdAt: row.created_at,
    })
  }
  const summary = [...grouped.values()]
    .map((e) => ({ ...e, activeQty: e.openQty + e.orderedQty }))
    .sort((a, b) => b.activeQty - a.activeQty || a.productName.localeCompare(b.productName))
  return { items, total, summary }
}

export interface CreateShortageInput {
  productId: string
  qtyBase: number
  reason?: string | null
  source?: 'lookup' | 'manual' | 'low_stock'
  customerRequestId?: string | null
  notes?: string | null
}

export function createShortage(ctx: ServiceContext, input: CreateShortageInput): ShortageView {
  assertPermission(ctx, 'shortage.manage')
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const product = getProduct(db, storeId, input.productId)
  if (!Number.isInteger(input.qtyBase) || input.qtyBase <= 0) throw badRequest('INVALID_QUANTITY', 'Shortage quantity must be a positive whole number of base units')
  if (product.status !== 'active') throw conflict('PRODUCT_ARCHIVED', 'Archived products cannot be added to the shortage book')
  const source = input.source ?? 'manual'
  if (!['lookup', 'manual', 'low_stock'].includes(source)) throw badRequest('INVALID_SOURCE', 'Shortage source must be lookup, manual or low_stock')
  let customerRequestId: string | null = null
  if (input.customerRequestId) {
    const request = db.prepare('SELECT * FROM customer_requests WHERE id = ? AND store_id = ?').get(input.customerRequestId, storeId) as
      | { id: string; product_id: string; status: string; shortage_id: string | null }
      | undefined
    if (!request) throw notFound('Customer request')
    if (request.product_id !== input.productId) throw conflict('REQUEST_PRODUCT_MISMATCH', 'The customer request is for a different product')
    if (['completed', 'cancelled'].includes(request.status)) throw conflict('REQUEST_CLOSED', 'Closed customer requests cannot receive a new shortage')
    customerRequestId = request.id
  }
  const id = newId()
  const now = nowIso(ctx)
  db.prepare(
    `INSERT INTO shortages(id, store_id, product_id, qty_base, reason, source, customer_request_id, status, notes, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?)`,
  ).run(id, storeId, input.productId, input.qtyBase, input.reason ?? null, source, customerRequestId, input.notes ?? null, ctx.actor.userId, now, now)
  if (customerRequestId) {
    db.prepare('UPDATE customer_requests SET shortage_id = COALESCE(shortage_id, ?), updated_at = ? WHERE id = ? AND store_id = ?').run(id, now, customerRequestId, storeId)
  }
  writeAudit(db, {
    storeId,
    actorUserId: ctx.actor.userId,
    action: 'shortage.created',
    entityType: 'shortage',
    entityId: id,
    reason: input.reason ?? null,
    after: { productId: input.productId, qtyBase: input.qtyBase, source, customerRequestId },
    now: ctx.now(),
  })
  return mapShortage(getShortageRow(db, storeId, id))
}

export interface UpdateShortageInput {
  qtyBase?: number
  status?: 'open' | 'ordered' | 'fulfilled' | 'cancelled'
  reason?: string | null
  notes?: string | null
}

const SHORTAGE_TRANSITIONS: Record<string, readonly string[]> = {
  open: ['ordered', 'fulfilled', 'cancelled'],
  ordered: ['open', 'fulfilled', 'cancelled'],
  fulfilled: [],
  cancelled: [],
}

interface LiveOrderLink {
  orderId: string
  orderNo: string
  orderStatus: string
}

/** A live purchase order (draft/placed/partial) whose lines still reference this shortage, if any. */
function liveOrderLinkForShortage(db: Db, storeId: string, shortageId: string): LiveOrderLink | undefined {
  const row = db
    .prepare(
      `SELECT po.id AS orderId, po.order_no AS orderNo, po.status AS orderStatus
       FROM purchase_order_lines pol JOIN purchase_orders po ON po.id = pol.order_id
       WHERE po.store_id = ? AND po.status IN ('draft', 'placed', 'partial') AND pol.source_shortage_ids_json LIKE ?
       ORDER BY po.created_at ASC, po.rowid ASC LIMIT 1`,
    )
    .get(storeId, `%"${shortageId}"%`) as LiveOrderLink | undefined
  return row
}

export function updateShortage(ctx: ServiceContext, id: string, input: UpdateShortageInput): ShortageView {
  assertPermission(ctx, 'shortage.manage')
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const before = getShortageRow(db, storeId, id)
  if (before.status === 'fulfilled' || before.status === 'cancelled') {
    throw conflict('SHORTAGE_CLOSED', `A ${before.status} shortage cannot be edited`, { status: before.status })
  }
  if (input.qtyBase !== undefined && (!Number.isInteger(input.qtyBase) || input.qtyBase <= 0)) {
    throw badRequest('INVALID_QUANTITY', 'Shortage quantity must be a positive whole number of base units')
  }
  // An ordered shortage that still backs a live purchase order cannot be reopened or re-quantified
  // in isolation: the PO line would keep contributing confirmed inbound and the open shortage would
  // be double-counted, and it could not be linked elsewhere (SHORTAGE_ALREADY_LINKED). Notes/reason
  // remain editable; edit quantities/status through the PO or cancel/receive the PO first.
  if (before.status === 'ordered') {
    const link = liveOrderLinkForShortage(db, storeId, id)
    const changingQty = input.qtyBase !== undefined && input.qtyBase !== Number(before.qty_base)
    const changingStatus = input.status !== undefined && input.status !== before.status
    if (link && (changingQty || changingStatus)) {
      throw conflict('SHORTAGE_LINKED_TO_ORDER', `This shortage is ordered on ${link.orderNo} (${link.orderStatus}); edit or cancel that purchase order instead of changing the shortage quantity/status`, link)
    }
  }
  if (input.status && input.status !== before.status && !SHORTAGE_TRANSITIONS[before.status].includes(input.status)) {
    throw conflict('INVALID_STATUS_TRANSITION', `Cannot move a shortage from ${before.status} to ${input.status}`, {
      from: before.status,
      allowed: SHORTAGE_TRANSITIONS[before.status],
    })
  }
  const now = nowIso(ctx)
  const nextQty = input.qtyBase ?? Number(before.qty_base)
  const nextStatus = input.status ?? before.status
  const nextReason = input.reason === undefined ? before.reason : input.reason
  const nextNotes = input.notes === undefined ? before.notes : input.notes
  db.prepare('UPDATE shortages SET qty_base = ?, status = ?, reason = ?, notes = ?, updated_at = ? WHERE id = ? AND store_id = ?').run(
    nextQty,
    nextStatus,
    nextReason,
    nextNotes,
    now,
    id,
    storeId,
  )
  const after = getShortageRow(db, storeId, id)
  writeAudit(db, {
    storeId,
    actorUserId: ctx.actor.userId,
    action: 'shortage.updated',
    entityType: 'shortage',
    entityId: id,
    reason: input.reason ?? null,
    before: { qtyBase: Number(before.qty_base), status: before.status, reason: before.reason, notes: before.notes },
    after: { qtyBase: Number(after.qty_base), status: after.status, reason: after.reason, notes: after.notes },
    now: ctx.now(),
  })
  return mapShortage(after)
}

// ---------------------------------------------------------------------------
// Purchase orders (ORD-03 / ORD-04)
// ---------------------------------------------------------------------------

interface PurchaseOrderRow {
  id: string
  store_id: string
  supplier_id: string
  order_no: string
  status: 'draft' | 'placed' | 'partial' | 'received' | 'cancelled'
  order_date: string
  expected_date: string | null
  notes: string | null
  created_by: string
  created_at: string
  updated_at: string
  placed_at: string | null
  cancelled_at: string | null
  cancel_reason: string | null
}

interface PurchaseOrderLineJoinRow {
  id: string
  order_id: string
  product_id: string
  qty_base: number
  unit_code: string
  qty_units: number
  unit_cost_paise: number
  expected_total_paise: number
  received_base_qty: number
  source_shortage_ids_json: string
  notes: string | null
  created_at: string
  product_name: string
  sku_code: string
  base_unit_label: string
}

export interface PurchaseOrderLineView {
  id: string
  orderId: string
  productId: string
  productName: string
  skuCode: string
  baseUnitLabel: string
  qtyBase: number
  unitCode: string
  qtyUnits: number
  unitCostPaise: number
  expectedTotalPaise: number
  receivedBaseQty: number
  pendingBaseQty: number
  sourceShortageIds: string[]
  notes: string | null
  createdAt: string
}

export interface PurchaseOrderView {
  id: string
  orderNo: string
  supplierId: string
  supplierName: string | null
  status: string
  orderDate: string
  expectedDate: string | null
  notes: string | null
  createdBy: string
  createdAt: string
  updatedAt: string
  placedAt: string | null
  cancelledAt: string | null
  cancelReason: string | null
  lines: PurchaseOrderLineView[]
  totals: { lineCount: number; totalQtyBase: number; receivedQtyBase: number; pendingQtyBase: number; expectedTotalPaise: number }
}

const PO_READ_PERMISSIONS: readonly Permission[] = ['purchase_order.manage', 'purchase.read', 'report.inventory', 'report.financial']
const PO_MANAGE_PERMISSION: Permission = 'purchase_order.manage'

function getPurchaseOrderRow(db: Db, storeId: string, id: string): PurchaseOrderRow {
  const row = db.prepare('SELECT * FROM purchase_orders WHERE id = ? AND store_id = ?').get(id, storeId) as PurchaseOrderRow | undefined
  if (!row) throw notFound('Purchase order')
  return row
}

function loadPurchaseOrderView(db: Db, storeId: string, row: PurchaseOrderRow): PurchaseOrderView {
  const supplier = db.prepare('SELECT name FROM suppliers WHERE id = ? AND store_id = ?').get(row.supplier_id, storeId) as { name: string } | undefined
  const lines = db
    .prepare(
      `SELECT pol.*, p.name AS product_name, p.sku_code AS sku_code, p.base_unit_label AS base_unit_label
       FROM purchase_order_lines pol JOIN products p ON p.id = pol.product_id
       WHERE pol.order_id = ? ORDER BY pol.rowid ASC`,
    )
    .all(row.id) as unknown as PurchaseOrderLineJoinRow[]
  const mapped: PurchaseOrderLineView[] = lines.map((line) => ({
    id: line.id,
    orderId: line.order_id,
    productId: line.product_id,
    productName: line.product_name,
    skuCode: line.sku_code,
    baseUnitLabel: line.base_unit_label,
    qtyBase: Number(line.qty_base),
    unitCode: line.unit_code,
    qtyUnits: Number(line.qty_units),
    unitCostPaise: Number(line.unit_cost_paise),
    expectedTotalPaise: Number(line.expected_total_paise),
    receivedBaseQty: Number(line.received_base_qty),
    pendingBaseQty: Math.max(0, Number(line.qty_base) - Number(line.received_base_qty)),
    sourceShortageIds: fromJson<string[]>(line.source_shortage_ids_json, []),
    notes: line.notes,
    createdAt: line.created_at,
  }))
  return {
    id: row.id,
    orderNo: row.order_no,
    supplierId: row.supplier_id,
    supplierName: supplier?.name ?? null,
    status: row.status,
    orderDate: row.order_date,
    expectedDate: row.expected_date,
    notes: row.notes,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    placedAt: row.placed_at,
    cancelledAt: row.cancelled_at,
    cancelReason: row.cancel_reason,
    lines: mapped,
    totals: {
      lineCount: mapped.length,
      totalQtyBase: mapped.reduce((s, l) => s + l.qtyBase, 0),
      receivedQtyBase: mapped.reduce((s, l) => s + l.receivedBaseQty, 0),
      pendingQtyBase: mapped.reduce((s, l) => s + l.pendingBaseQty, 0),
      expectedTotalPaise: mapped.reduce((s, l) => s + l.expectedTotalPaise, 0),
    },
  }
}

export function getPurchaseOrder(ctx: ServiceContext, id: string): PurchaseOrderView {
  assertAnyPermission(ctx, PO_READ_PERMISSIONS)
  return loadPurchaseOrderView(ctx.db, ctx.actor.storeId, getPurchaseOrderRow(ctx.db, ctx.actor.storeId, id))
}

export interface PurchaseOrderFilters {
  status?: string
  supplierId?: string
  q?: string
  limit?: number
  offset?: number
}

export function listPurchaseOrders(
  ctx: ServiceContext,
  filters: PurchaseOrderFilters = {},
): { items: PurchaseOrderView[]; total: number } {
  assertAnyPermission(ctx, PO_READ_PERMISSIONS)
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const where: string[] = ['po.store_id = ?']
  const params: unknown[] = [storeId]
  if (filters.status) {
    if (!['draft', 'placed', 'partial', 'received', 'cancelled'].includes(filters.status)) throw badRequest('INVALID_STATUS_FILTER', 'Unknown purchase order status filter')
    where.push('po.status = ?')
    params.push(filters.status)
  }
  if (filters.supplierId) {
    where.push('po.supplier_id = ?')
    params.push(filters.supplierId)
  }
  if (filters.q) {
    where.push('(po.order_no LIKE ? OR COALESCE(s.name, \'\') LIKE ?)')
    const like = `%${filters.q}%`
    params.push(like, like)
  }
  const whereSql = where.join(' AND ')
  const total = (
    db
      .prepare(`SELECT COUNT(*) AS c FROM purchase_orders po LEFT JOIN suppliers s ON s.id = po.supplier_id WHERE ${whereSql}`)
      .get(...(params as never[])) as { c: number }
  ).c
  const limit = Math.min(Math.max(filters.limit ?? 50, 1), 200)
  const offset = Math.max(filters.offset ?? 0, 0)
  const rows = db
    .prepare(`SELECT po.* FROM purchase_orders po LEFT JOIN suppliers s ON s.id = po.supplier_id WHERE ${whereSql} ORDER BY po.created_at DESC, po.order_no DESC LIMIT ? OFFSET ?`)
    .all(...(params as never[]), limit, offset) as unknown as PurchaseOrderRow[]
  return { items: rows.map((row) => loadPurchaseOrderView(db, storeId, row)), total }
}

export interface PurchaseOrderLineInput {
  productId: string
  qtyBase: number
  unitCode?: string
  unitCostPaise?: number
  sourceShortageIds?: string[]
  notes?: string | null
}

export interface PurchaseOrderInput {
  supplierId: string
  expectedDate?: string | null
  notes?: string | null
  lines: PurchaseOrderLineInput[]
}

export interface PurchaseOrderUpdateInput {
  supplierId?: string
  expectedDate?: string | null
  notes?: string | null
  lines?: PurchaseOrderLineInput[]
}

interface ValidatedLine {
  id: string
  productId: string
  qtyBase: number
  unitCode: string
  qtyUnits: number
  unitCostPaise: number
  expectedTotalPaise: number
  sourceShortageIds: string[]
  notes: string | null
}

function lastLandedCostForProduct(db: Db, storeId: string, productId: string): number {
  const row = db
    .prepare('SELECT landed_cost_micros FROM lots WHERE store_id = ? AND product_id = ? ORDER BY created_at DESC, id DESC LIMIT 1')
    .get(storeId, productId) as { landed_cost_micros: number } | undefined
  return row ? Number(row.landed_cost_micros) : 0
}

function validateSupplierForOrder(db: Db, storeId: string, supplierId: string): { id: string; active: number; name: string } {
  const supplier = db.prepare('SELECT id, active, name FROM suppliers WHERE id = ? AND store_id = ?').get(supplierId, storeId) as
    | { id: string; active: number; name: string }
    | undefined
  if (!supplier) throw notFound('Supplier')
  if (supplier.active !== 1) throw conflict('SUPPLIER_INACTIVE', 'Inactive suppliers cannot receive new purchase orders')
  return supplier
}

function validateExpectedDate(expectedDate: string | null | undefined, orderDate: string): string | null {
  if (expectedDate === undefined || expectedDate === null || expectedDate === '') return null
  if (!isIsoDate(expectedDate)) throw badRequest('INVALID_EXPECTED_DATE', 'Expected receipt date must be a real ISO date (YYYY-MM-DD)')
  if (expectedDate < orderDate) throw badRequest('INVALID_EXPECTED_DATE', 'Expected receipt date cannot be before the order date')
  return expectedDate
}

/**
 * Validate the ordered lines, resolve purchase units / pack multiples / default costs and
 * verify linked shortages. Does not write anything.
 */
function buildOrderLines(
  db: Db,
  storeId: string,
  inputLines: PurchaseOrderLineInput[],
  options: { orderDate: string; currentOrderId?: string },
): ValidatedLine[] {
  if (!Array.isArray(inputLines) || inputLines.length === 0) throw badRequest('VALIDATION_ERROR', 'A purchase order needs at least one line')
  if (inputLines.length > 200) throw badRequest('VALIDATION_ERROR', 'A purchase order may contain at most 200 lines')
  const seenShortages = new Set<string>()
  const out: ValidatedLine[] = []
  for (const [index, line] of inputLines.entries()) {
    const label = `Line ${index + 1}`
    if (!line || typeof line.productId !== 'string' || !line.productId) throw badRequest('VALIDATION_ERROR', `${label}: productId is required`)
    const product = getProduct(db, storeId, line.productId)
    if (product.status !== 'active') throw conflict('PRODUCT_ARCHIVED', `${label}: archived products cannot be ordered`)
    if (!Number.isInteger(line.qtyBase) || line.qtyBase <= 0) throw badRequest('INVALID_QUANTITY', `${label}: qtyBase must be a positive whole number of base units`)
    const units = getProductUnits(db, product.id)
    let unit = line.unitCode
      ? units.find((u) => u.code === line.unitCode)
      : units.find((u) => u.can_purchase === 1 && u.is_default_purchase === 1) ?? units.find((u) => u.can_purchase === 1 && u.factor_to_base === 1) ?? units.find((u) => u.can_purchase === 1)
    if (line.unitCode && !unit) throw badRequest('UNKNOWN_UNIT', `${label}: unit "${line.unitCode}" is not configured for this product`)
    if (!unit || unit.can_purchase !== 1) throw conflict('UNIT_NOT_PURCHASABLE', `${label}: the selected unit cannot be purchased`)
    if (line.qtyBase % unit.factor_to_base !== 0) {
      throw badRequest('PACK_MULTIPLE_REQUIRED', `${label}: qtyBase must be a whole multiple of the purchase unit "${unit.code}" (${unit.factor_to_base} base units)`, {
        productId: product.id,
        unitCode: unit.code,
        factorToBase: unit.factor_to_base,
        qtyBase: line.qtyBase,
      })
    }
    const qtyUnits = line.qtyBase / unit.factor_to_base
    let unitCostPaise: number
    if (line.unitCostPaise === undefined || line.unitCostPaise === null) {
      unitCostPaise = divRound(lastLandedCostForProduct(db, storeId, product.id) * unit.factor_to_base, 1_000_000)
    } else {
      if (!Number.isInteger(line.unitCostPaise) || line.unitCostPaise < 0) throw badRequest('INVALID_COST', `${label}: unitCostPaise must be a non-negative integer paise amount`)
      unitCostPaise = line.unitCostPaise
    }
    const sourceShortageIds: string[] = []
    for (const rawId of line.sourceShortageIds ?? []) {
      if (typeof rawId !== 'string' || !rawId) throw badRequest('VALIDATION_ERROR', `${label}: sourceShortageIds must contain shortage ids`)
      if (seenShortages.has(rawId)) throw badRequest('DUPLICATE_SHORTAGE_LINK', `${label}: shortage ${rawId} is linked more than once`)
      seenShortages.add(rawId)
      const shortage = db.prepare('SELECT id, product_id, status FROM shortages WHERE id = ? AND store_id = ?').get(rawId, storeId) as
        | { id: string; product_id: string; status: string }
        | undefined
      if (!shortage) throw notFound('Shortage')
      if (shortage.product_id !== product.id) throw conflict('SHORTAGE_PRODUCT_MISMATCH', `${label}: shortage ${rawId} belongs to a different product`)
      if (!['open', 'ordered'].includes(shortage.status)) throw conflict('SHORTAGE_CLOSED', `${label}: shortage ${rawId} is ${shortage.status} and cannot be ordered`)
      // A shortage already linked to another live order must not be double-counted as inbound.
      const linked = db
        .prepare(
          `SELECT pol.order_id AS order_id FROM purchase_order_lines pol JOIN purchase_orders po ON po.id = pol.order_id
           WHERE po.store_id = ? AND po.status IN ('draft', 'placed', 'partial') AND pol.source_shortage_ids_json LIKE ?`,
        )
        .all(storeId, `%"${rawId}"%`) as Array<{ order_id: string }>
      if (linked.some((l) => l.order_id !== options.currentOrderId)) {
        throw conflict('SHORTAGE_ALREADY_LINKED', `${label}: shortage ${rawId} is already linked to another open purchase order`)
      }
      sourceShortageIds.push(rawId)
    }
    out.push({
      id: newId(),
      productId: product.id,
      qtyBase: line.qtyBase,
      unitCode: unit.code,
      qtyUnits,
      unitCostPaise,
      expectedTotalPaise: qtyUnits * unitCostPaise,
      sourceShortageIds,
      notes: line.notes ?? null,
    })
  }
  return out
}

function insertOrderLines(db: Db, orderId: string, lines: ValidatedLine[], now: string): void {
  for (const line of lines) {
    db.prepare(
      `INSERT INTO purchase_order_lines(id, order_id, product_id, qty_base, unit_code, qty_units, unit_cost_paise, expected_total_paise, received_base_qty, source_shortage_ids_json, notes, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
    ).run(line.id, orderId, line.productId, line.qtyBase, line.unitCode, line.qtyUnits, line.unitCostPaise, line.expectedTotalPaise, toJson(line.sourceShortageIds), line.notes, now)
  }
}

export function createPurchaseOrder(ctx: ServiceContext, input: PurchaseOrderInput): PurchaseOrderView {
  assertPermission(ctx, PO_MANAGE_PERMISSION)
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const supplier = validateSupplierForOrder(db, storeId, input.supplierId)
  const orderDate = businessDate(ctx)
  const expectedDate = validateExpectedDate(input.expectedDate, orderDate)
  const lines = buildOrderLines(db, storeId, input.lines, { orderDate })
  const nowDate = ctx.now()
  const now = nowDate.toISOString()
  const id = newId()
  const { no } = allocateSequence(db, storeId, { settingKey: 'reorder.next_order_no', table: 'purchase_orders', column: 'order_no', prefix: 'ORDER', now: nowDate })
  db.prepare(
    `INSERT INTO purchase_orders(id, store_id, supplier_id, order_no, status, order_date, expected_date, notes, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?)`,
  ).run(id, storeId, supplier.id, no, orderDate, expectedDate, input.notes ?? null, ctx.actor.userId, now, now)
  insertOrderLines(db, id, lines, now)
  writeAudit(db, {
    storeId,
    actorUserId: ctx.actor.userId,
    action: 'purchase_order.created',
    entityType: 'purchase_order',
    entityId: id,
    after: { orderNo: no, supplierId: supplier.id, status: 'draft', lines: lines.length, expectedTotalPaise: lines.reduce((s, l) => s + l.expectedTotalPaise, 0) },
    now: nowDate,
  })
  return loadPurchaseOrderView(db, storeId, getPurchaseOrderRow(db, storeId, id))
}

export function updatePurchaseOrder(ctx: ServiceContext, id: string, input: PurchaseOrderUpdateInput): PurchaseOrderView {
  assertPermission(ctx, PO_MANAGE_PERMISSION)
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const before = loadPurchaseOrderView(db, storeId, getPurchaseOrderRow(db, storeId, id))
  if (before.status !== 'draft') {
    throw conflict('ORDER_NOT_DRAFT', 'Only draft purchase orders can be edited', { status: before.status })
  }
  const supplierId = input.supplierId ?? before.supplierId
  if (input.supplierId && input.supplierId !== before.supplierId) validateSupplierForOrder(db, storeId, input.supplierId)
  const expectedDate = input.expectedDate === undefined ? before.expectedDate : validateExpectedDate(input.expectedDate, before.orderDate)
  const notes = input.notes === undefined ? before.notes : input.notes
  const nowDate = ctx.now()
  const now = nowDate.toISOString()

  let newLineCount = before.lines.length
  let totalPaise = before.totals.expectedTotalPaise
  if (input.lines !== undefined) {
    const existingShortageIds = before.lines.flatMap((l) => l.sourceShortageIds)
    const lines = buildOrderLines(db, storeId, input.lines, { orderDate: before.orderDate, currentOrderId: id })
    // Keep verification meaningful: orders are drafts, so replacing lines is safe.
    db.prepare('DELETE FROM purchase_order_lines WHERE order_id = ?').run(id)
    insertOrderLines(db, id, lines, now)
    newLineCount = lines.length
    totalPaise = lines.reduce((s, l) => s + l.expectedTotalPaise, 0)
    void existingShortageIds
  }
  db.prepare('UPDATE purchase_orders SET supplier_id = ?, expected_date = ?, notes = ?, updated_at = ? WHERE id = ? AND store_id = ?').run(
    supplierId,
    expectedDate,
    notes,
    now,
    id,
    storeId,
  )
  writeAudit(db, {
    storeId,
    actorUserId: ctx.actor.userId,
    action: 'purchase_order.updated',
    entityType: 'purchase_order',
    entityId: id,
    before: { supplierId: before.supplierId, expectedDate: before.expectedDate, notes: before.notes, lines: before.lines.length, expectedTotalPaise: before.totals.expectedTotalPaise },
    after: { supplierId, expectedDate, notes, lines: newLineCount, expectedTotalPaise: totalPaise },
    now: nowDate,
  })
  return loadPurchaseOrderView(db, storeId, getPurchaseOrderRow(db, storeId, id))
}

/** Mark linked open shortages as ordered and audit each transition. */
function markLinkedShortagesOrdered(ctx: ServiceContext, order: PurchaseOrderView, now: string): void {
  const db = ctx.db
  const seen = new Set<string>()
  for (const line of order.lines) {
    for (const shortageId of line.sourceShortageIds) {
      if (seen.has(shortageId)) continue
      seen.add(shortageId)
      const shortage = db.prepare('SELECT id, status FROM shortages WHERE id = ? AND store_id = ?').get(shortageId, ctx.actor.storeId) as
        | { id: string; status: string }
        | undefined
      if (!shortage) throw notFound('Shortage')
      if (shortage.status === 'open') {
        db.prepare("UPDATE shortages SET status = 'ordered', updated_at = ? WHERE id = ? AND store_id = ?").run(now, shortageId, ctx.actor.storeId)
        writeAudit(db, {
          storeId: ctx.actor.storeId,
          actorUserId: ctx.actor.userId,
          action: 'shortage.ordered',
          entityType: 'shortage',
          entityId: shortageId,
          before: { status: 'open' },
          after: { status: 'ordered', orderId: order.id, orderNo: order.orderNo },
          now: ctx.now(),
        })
      }
    }
  }
}

/** On cancellation, pending shortages linked to the order go back to open so they are not silently lost. */
function releaseLinkedShortages(ctx: ServiceContext, order: PurchaseOrderView, now: string): void {
  const db = ctx.db
  const seen = new Set<string>()
  for (const line of order.lines) {
    for (const shortageId of line.sourceShortageIds) {
      if (seen.has(shortageId)) continue
      seen.add(shortageId)
      const shortage = db.prepare('SELECT id, status FROM shortages WHERE id = ? AND store_id = ?').get(shortageId, ctx.actor.storeId) as
        | { id: string; status: string }
        | undefined
      if (!shortage) continue
      if (shortage.status === 'ordered') {
        db.prepare("UPDATE shortages SET status = 'open', updated_at = ? WHERE id = ? AND store_id = ?").run(now, shortageId, ctx.actor.storeId)
        writeAudit(db, {
          storeId: ctx.actor.storeId,
          actorUserId: ctx.actor.userId,
          action: 'shortage.released',
          entityType: 'shortage',
          entityId: shortageId,
          before: { status: 'ordered' },
          after: { status: 'open', releasedFromOrderId: order.id, releasedFromOrderNo: order.orderNo },
          now: ctx.now(),
        })
      }
    }
  }
}

export function placePurchaseOrder(ctx: ServiceContext, id: string): PurchaseOrderView {
  assertPermission(ctx, PO_MANAGE_PERMISSION)
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const row = getPurchaseOrderRow(db, storeId, id)
  if (row.status !== 'draft') throw conflict('ORDER_NOT_DRAFT', 'Only draft purchase orders can be placed', { status: row.status })
  const before = loadPurchaseOrderView(db, storeId, row)
  if (before.lines.length === 0) throw conflict('ORDER_EMPTY', 'A purchase order without lines cannot be placed')
  const nowDate = ctx.now()
  const now = nowDate.toISOString()
  db.prepare("UPDATE purchase_orders SET status = 'placed', placed_at = ?, updated_at = ? WHERE id = ? AND store_id = ?").run(now, now, id, storeId)
  markLinkedShortagesOrdered(ctx, before, now)
  // SYS-16: placing the order is a local commitment. Sending it to the supplier
  // is a durable external operation in the same transaction: it does not gate
  // the counter and is never claimed as sent without a provider/manual ack.
  enqueueOutboxOperation(db, {
    storeId,
    kind: 'supplier_order',
    idempotencyKey: `supplier-order:${id}`,
    payload: {
      orderId: id,
      orderNo: before.orderNo,
      supplierId: before.supplierId,
      supplierName: before.supplierName,
      placedAt: now,
      expectedDate: before.expectedDate,
      lineCount: before.totals.lineCount,
      totalQtyBase: before.totals.totalQtyBase,
      expectedTotalPaise: before.totals.expectedTotalPaise,
    },
    sourceType: 'purchase_order',
    sourceId: id,
    sourceCreatedAt: before.createdAt,
    createdBy: ctx.actor.userId,
    actorUserId: ctx.actor.userId,
    now: nowDate,
  })
  writeAudit(db, {
    storeId,
    actorUserId: ctx.actor.userId,
    action: 'purchase_order.placed',
    entityType: 'purchase_order',
    entityId: id,
    before: { status: 'draft' },
    after: { status: 'placed', placedAt: now },
    now: nowDate,
  })
  return loadPurchaseOrderView(db, storeId, getPurchaseOrderRow(db, storeId, id))
}

export interface CancelPurchaseOrderInput {
  reason: string
}

export function cancelPurchaseOrder(ctx: ServiceContext, id: string, input: CancelPurchaseOrderInput): PurchaseOrderView {
  assertPermission(ctx, PO_MANAGE_PERMISSION)
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const reason = (input.reason ?? '').trim()
  if (!reason) throw badRequest('REASON_REQUIRED', 'A cancellation reason is required')
  const row = getPurchaseOrderRow(db, storeId, id)
  if (!['draft', 'placed', 'partial'].includes(row.status)) {
    throw conflict('ORDER_NOT_CANCELLABLE', `A ${row.status} purchase order cannot be cancelled`, { status: row.status })
  }
  const before = loadPurchaseOrderView(db, storeId, row)
  const nowDate = ctx.now()
  const now = nowDate.toISOString()
  db.prepare("UPDATE purchase_orders SET status = 'cancelled', cancelled_at = ?, cancel_reason = ?, updated_at = ? WHERE id = ? AND store_id = ?").run(now, reason, now, id, storeId)
  releaseLinkedShortages(ctx, before, now)
  // SYS-16: a still-open supplier-order transmission is cancelled with its
  // source; an already-confirmed send remains as immutable evidence.
  cancelOutboxForSource(db, {
    storeId,
    sourceType: 'purchase_order',
    sourceId: id,
    reason: `Purchase order ${before.orderNo} cancelled: ${reason}`,
    actorUserId: ctx.actor.userId,
    now: nowDate,
  })
  writeAudit(db, {
    storeId,
    actorUserId: ctx.actor.userId,
    action: 'purchase_order.cancelled',
    entityType: 'purchase_order',
    entityId: id,
    reason,
    before: { status: before.status, pendingQtyBase: before.totals.pendingQtyBase },
    after: { status: 'cancelled', cancelledAt: now, cancelReason: reason },
    now: nowDate,
  })
  return loadPurchaseOrderView(db, storeId, getPurchaseOrderRow(db, storeId, id))
}

export type PurchaseOrderExportFormat = 'csv' | 'text' | 'json'

export interface PurchaseOrderExport {
  format: PurchaseOrderExportFormat
  filename: string
  contentType: string
  body: string | PurchaseOrderView
}

/** Local export of a purchase order. Read-only: never posts stock or changes order state. */
export function exportPurchaseOrder(ctx: ServiceContext, id: string, format: PurchaseOrderExportFormat = 'json'): PurchaseOrderExport {
  assertAnyPermission(ctx, PO_READ_PERMISSIONS)
  if (!['csv', 'text', 'json'].includes(format)) throw badRequest('INVALID_FORMAT', 'format must be csv, text or json')
  const order = loadPurchaseOrderView(ctx.db, ctx.actor.storeId, getPurchaseOrderRow(ctx.db, ctx.actor.storeId, id))
  if (format === 'json') return { format, filename: `${order.orderNo}.json`, contentType: 'application/json; charset=utf-8', body: order }
  if (format === 'csv') {
    const header = ['orderNo', 'supplier', 'orderDate', 'expectedDate', 'lineNo', 'sku', 'product', 'qtyBase', 'unitCode', 'qtyUnits', 'unitCostPaise', 'expectedTotalPaise', 'receivedBaseQty', 'pendingBaseQty', 'sourceShortageIds']
    const rows = order.lines.map((line, index) =>
      csvRow([
        order.orderNo,
        order.supplierName ?? '',
        order.orderDate,
        order.expectedDate ?? '',
        index + 1,
        line.skuCode,
        line.productName,
        line.qtyBase,
        line.unitCode,
        line.qtyUnits,
        line.unitCostPaise,
        line.expectedTotalPaise,
        line.receivedBaseQty,
        line.pendingBaseQty,
        line.sourceShortageIds.join(' '),
      ]),
    )
    return { format, filename: `${order.orderNo}.csv`, contentType: 'text/csv; charset=utf-8', body: [csvRow(header), ...rows].join('\r\n') + '\r\n' }
  }
  const lines: string[] = [
    `PURCHASE ORDER ${order.orderNo}`,
    `Supplier: ${order.supplierName ?? order.supplierId}`,
    `Status: ${order.status}`,
    `Order date: ${order.orderDate}`,
    `Expected receipt: ${order.expectedDate ?? 'not specified'}`,
    '',
    'Line  SKU                 Product                              Qty      Unit        Unit cost   Total        Received  Pending',
  ]
  order.lines.forEach((line, index) => {
    lines.push(
      `${String(index + 1).padEnd(5)} ${line.skuCode.padEnd(19)} ${line.productName.slice(0, 34).padEnd(36)} ${String(line.qtyBase).padStart(8)} ${line.unitCode.padEnd(11)} ${String(line.unitCostPaise).padStart(10)} ${String(line.expectedTotalPaise).padStart(12)} ${String(line.receivedBaseQty).padStart(9)} ${String(line.pendingBaseQty).padStart(8)}`,
    )
  })
  lines.push('', `Total expected: ${order.totals.expectedTotalPaise} paise (${(order.totals.expectedTotalPaise / 100).toFixed(2)} INR)`)
  lines.push(`Total qty base: ${order.totals.totalQtyBase} | pending: ${order.totals.pendingQtyBase}`)
  if (order.notes) lines.push('', `Notes: ${order.notes}`)
  lines.push('', 'This is a local purchase order draft/record; it does not post stock or create a payable.')
  return { format, filename: `${order.orderNo}.txt`, contentType: 'text/plain; charset=utf-8', body: lines.join('\n') + '\n' }
}

/** Small helper used by tests and callers that need a bounded page tuple. */
export function pageFromQuery(query: Record<string, unknown>, defaults = { limit: 50, max: 200 }): { limit: number; offset: number } {
  return pagination(query, defaults)
}
