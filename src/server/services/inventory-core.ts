/**
 * Shared inventory primitives used by purchasing, sales, returns, counts,
 * expiry and recalls. Every stock change goes through appendStockMovement;
 * balances are always derived from the append-only stock_movements table.
 */
import type { Db } from '../db'
import { newId, withImmediate } from '../db'
import type { ServiceContext } from '../context'
import { badRequest, conflict, notFound } from '../../shared/errors'
import { normalizeExpiry } from '../../shared/dates'

export const STOCK_STATES = ['saleable', 'reserved', 'quarantined', 'expired', 'recalled', 'returned', 'disposed', 'in_transit'] as const
export type StockState = (typeof STOCK_STATES)[number]

export interface LotRow {
  id: string
  store_id: string
  product_id: string
  supplier_id: string | null
  purchase_id: string | null
  purchase_line_id: string | null
  batch_no: string
  expiry_date: string
  expiry_precision: 'day' | 'month'
  mrp_paise: number
  pack_size_base: number
  rack: string | null
  landed_cost_micros: number
  received_base_qty: number
  is_opening: number
  created_by: string | null
  created_at: string
}

export interface ProductRow {
  id: string
  store_id: string
  sku_code: string
  name: string
  brand: string | null
  generic_name: string | null
  strength: string | null
  dosage_form: string | null
  route: string | null
  release_type: string | null
  manufacturer: string | null
  pack_size_base: number
  pack_label: string
  base_unit_label: string
  boxes_per_case: number | null
  barcode: string | null
  category: string | null
  default_rack: string | null
  splittable: number
  status: 'active' | 'archived'
  composition_json: string
  provenance_json: string
  notes: string | null
  version: number
  created_at: string
  updated_at: string
}

export interface ProductUnitRow {
  id: string
  product_id: string
  code: string
  label: string
  factor_to_base: number
  can_sell: number
  can_purchase: number
  is_default_sale: number
  is_default_purchase: number
  created_at: string
}

export interface ProductRuleRow {
  id: string
  store_id: string
  product_id: string
  effective_from: string
  effective_to: string | null
  hsn: string
  gst_rate_bp: number
  tax_inclusive: number
  schedule: 'otc' | 'h' | 'h1' | 'x' | 'ndps' | 'unverified'
  prescription_required: number
  classification_verified: number
  storage_class: string | null
  source: string | null
  verified_at: string | null
  created_by: string | null
  created_at: string
}

export function getLot(db: Db, storeId: string, lotId: string): LotRow {
  const row = db.prepare('SELECT * FROM lots WHERE id = ? AND store_id = ?').get(lotId, storeId) as LotRow | undefined
  if (!row) throw notFound('Stock lot')
  return row
}

export function getProduct(db: Db, storeId: string, productId: string): ProductRow {
  const row = db.prepare('SELECT * FROM products WHERE id = ? AND store_id = ?').get(productId, storeId) as ProductRow | undefined
  if (!row) throw notFound('Product')
  return row
}

export function getProductUnits(db: Db, productId: string): ProductUnitRow[] {
  return db.prepare('SELECT * FROM product_units WHERE product_id = ? ORDER BY factor_to_base, code').all(productId) as unknown as ProductUnitRow[]
}

export function getProductUnit(db: Db, productId: string, code: string): ProductUnitRow {
  const row = db.prepare('SELECT * FROM product_units WHERE product_id = ? AND code = ?').get(productId, code) as ProductUnitRow | undefined
  if (!row) throw conflict('UNKNOWN_UNIT', `Unit "${code}" is not configured for this product`)
  return row
}

/**
 * Resolve the single effective rule for a product on a business date. Rules
 * are contiguous/non-overlapping by service validation; the latest
 * effective_from wins. Returns null when no rule covers the date.
 */
export function getRuleForDate(db: Db, storeId: string, productId: string, dateIso: string): ProductRuleRow | null {
  const row = db
    .prepare(
      `SELECT * FROM product_rules WHERE store_id = ? AND product_id = ? AND effective_from <= ? AND (effective_to IS NULL OR effective_to >= ?)
       ORDER BY effective_from DESC LIMIT 1`,
    )
    .get(storeId, productId, dateIso, dateIso) as ProductRuleRow | undefined
  return row ?? null
}

export function getRuleRow(db: Db, ruleId: string): ProductRuleRow {
  const row = db.prepare('SELECT * FROM product_rules WHERE id = ?').get(ruleId) as ProductRuleRow | undefined
  if (!row) throw notFound('Product rule')
  return row
}

export function stockStateBalance(db: Db, lotId: string, state: StockState): number {
  const row = db
    .prepare('SELECT COALESCE(SUM(qty_delta), 0) AS qty FROM stock_movements WHERE lot_id = ? AND state = ?')
    .get(lotId, state) as { qty: number }
  return Number(row.qty ?? 0)
}

export function lotBalances(db: Db, lotId: string): Record<StockState, number> {
  const rows = db.prepare('SELECT state, COALESCE(SUM(qty_delta), 0) AS qty FROM stock_movements WHERE lot_id = ? GROUP BY state').all(lotId) as Array<{ state: StockState; qty: number }>
  const out = Object.fromEntries(STOCK_STATES.map((s) => [s, 0])) as Record<StockState, number>
  for (const r of rows) out[r.state] = Number(r.qty ?? 0)
  return out
}

export function saleableBalance(db: Db, lotId: string): number {
  return stockStateBalance(db, lotId, 'saleable')
}

export function productSaleable(db: Db, storeId: string, productId: string): number {
  const row = db
    .prepare("SELECT COALESCE(SUM(m.qty_delta), 0) AS qty FROM stock_movements m WHERE m.store_id = ? AND m.product_id = ? AND m.state = 'saleable'")
    .get(storeId, productId) as { qty: number }
  return Number(row.qty ?? 0)
}

export interface MovementInput {
  storeId: string
  lotId: string
  productId: string
  movementGroupId?: string
  type: string
  state: StockState
  qtyDelta: number
  sourceType: string
  sourceId?: string | null
  reason?: string | null
  actorUserId?: string | null
  businessDate: string
  now: Date
}

/** Append one immutable movement. Never updates an existing quantity. */
export function appendStockMovement(db: Db, input: MovementInput): { id: string; movementGroupId: string } {
  return withImmediate(db, () => appendStockMovementInTransaction(db, input))
}

function appendStockMovementInTransaction(db: Db, input: MovementInput): { id: string; movementGroupId: string } {
  if (!Number.isInteger(input.qtyDelta) || input.qtyDelta === 0) throw badRequest('INVALID_STOCK_DELTA', 'Stock movement quantity must be a non-zero whole base unit')
  if (!STOCK_STATES.includes(input.state)) throw badRequest('INVALID_STOCK_STATE', `Unknown stock state: ${input.state}`)
  if (!input.businessDate) throw badRequest('VALIDATION_ERROR', 'Business date is required for a stock movement')
  const lot = getLot(db, input.storeId, input.lotId)
  if (lot.product_id !== input.productId) throw conflict('LOT_PRODUCT_MISMATCH', 'The selected lot does not belong to this product')
  if (input.qtyDelta < 0) {
    // Every state bucket is non-negative. This check runs inside the caller's
    // BEGIN IMMEDIATE transaction; the migration v2 trigger is the backstop.
    const available = stockStateBalance(db, input.lotId, input.state)
    if (available + input.qtyDelta < 0) {
      throw conflict('INSUFFICIENT_STOCK', `Movement would overdraw ${input.state} stock for batch ${lot.batch_no}`, {
        lotId: input.lotId,
        batchNo: lot.batch_no,
        state: input.state,
        available,
        requested: Math.abs(input.qtyDelta),
      })
    }
  }
  const id = newId()
  const groupId = input.movementGroupId ?? newId()
  db.prepare(
    `INSERT INTO stock_movements(id, store_id, lot_id, product_id, movement_group_id, type, state, qty_delta, source_type, source_id, reason, actor_user_id, business_date, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.storeId,
    input.lotId,
    input.productId,
    groupId,
    input.type,
    input.state,
    input.qtyDelta,
    input.sourceType,
    input.sourceId ?? null,
    input.reason ?? null,
    input.actorUserId ?? null,
    input.businessDate,
    input.now.toISOString(),
  )
  return { id, movementGroupId: groupId }
}

/** Move units between state buckets atomically (two ledger rows, one group). */
export function moveStockState(
  db: Db,
  input: Omit<MovementInput, 'state' | 'qtyDelta'> & { qtyBase: number; from: StockState; to: StockState },
): string {
  return withImmediate(db, () => moveStockStateInTransaction(db, input))
}

function moveStockStateInTransaction(
  db: Db,
  input: Omit<MovementInput, 'state' | 'qtyDelta'> & { qtyBase: number; from: StockState; to: StockState },
): string {
  if (!Number.isInteger(input.qtyBase) || input.qtyBase <= 0) throw badRequest('INVALID_QUANTITY', 'Quantity must be a positive whole number of base units')
  const available = stockStateBalance(db, input.lotId, input.from)
  if (available < input.qtyBase) {
    throw conflict('INSUFFICIENT_STOCK', `Only ${Math.max(0, available)} base units are available in ${input.from}`, {
      lotId: input.lotId,
      available: Math.max(0, available),
      requested: input.qtyBase,
      state: input.from,
    })
  }
  const groupId = input.movementGroupId ?? newId()
  appendStockMovement(db, { ...input, movementGroupId: groupId, state: input.from, qtyDelta: -input.qtyBase })
  appendStockMovement(db, { ...input, movementGroupId: groupId, state: input.to, qtyDelta: input.qtyBase })
  return groupId
}

export function activeRecallForBatch(db: Db, storeId: string, productId: string, batchNo: string): { id: string } | undefined {
  return db
    .prepare("SELECT id FROM recalls WHERE store_id = ? AND product_id = ? AND batch_no = ? AND status = 'active' LIMIT 1")
    .get(storeId, productId, batchNo) as { id: string } | undefined
}

export interface EligibleLot extends LotRow {
  saleable: number
  rack_display: string
  active_recall_id: string | null
}

/**
 * Return FEFO-ordered saleable lots that can be sold on businessDate. Blocked
 * states are absent because balances are state-specific; expired lots, active
 * recalls and zero balances are excluded defensively at commit time.
 *
 * INV-08 defence-in-depth: a lot recorded in any open (`pending_review`)
 * temperature excursion is excluded even if it has a saleable balance again
 * (e.g. a return disposition or adjustment added stock while the review is
 * still open). The excursion flow quarantines saleable AND reserved units and
 * suspends active holds, so this gate is a backstop, not the primary control.
 */
export function listEligibleLots(db: Db, storeId: string, productId: string, businessDate: string): EligibleLot[] {
  const rows = db
    .prepare(
      `SELECT l.*, COALESCE(SUM(CASE WHEN m.state = 'saleable' THEN m.qty_delta ELSE 0 END), 0) AS saleable,
              COALESCE(p.default_rack, '') AS product_rack,
              (SELECT r.id FROM recalls r WHERE r.store_id = l.store_id AND r.product_id = l.product_id AND r.batch_no = l.batch_no AND r.status = 'active' LIMIT 1) AS active_recall_id
       FROM lots l
       JOIN products p ON p.id = l.product_id
       LEFT JOIN stock_movements m ON m.lot_id = l.id
       WHERE l.store_id = ? AND l.product_id = ? AND l.expiry_date >= ?
         AND NOT EXISTS (
           SELECT 1 FROM temperature_excursion_lots el
           JOIN temperature_excursions e ON e.id = el.excursion_id AND e.store_id = el.store_id
           WHERE el.lot_id = l.id AND el.disposition = 'pending' AND e.status = 'pending_review'
         )
       GROUP BY l.id
       HAVING saleable > 0 AND active_recall_id IS NULL
       ORDER BY l.expiry_date ASC, l.created_at ASC, l.id ASC`,
    )
    .all(storeId, productId, businessDate) as unknown as Array<LotRow & { saleable: number; product_rack: string; active_recall_id: string | null }>
  return rows.map((r) => ({ ...r, rack_display: r.rack || r.product_rack || 'Unassigned' }))
}

export interface SaleAllocation {
  lot: EligibleLot
  qtyBase: number
  mrpPaise: number
  packSizeBase: number
  unitCostMicros: number
}

/**
 * Plan and validate lot allocations for a sale. If explicit allocations are
 * supplied they are checked against current eligible stock; otherwise FEFO is
 * used. Caller must invoke inside the posting transaction immediately before
 * writing movements so the check and decrement are atomic.
 */
export function planSaleAllocations(
  db: Db,
  input: { storeId: string; productId: string; qtyBase: number; businessDate: string; explicit?: Array<{ lotId: string; qtyBase: number }> },
): SaleAllocation[] {
  if (!Number.isInteger(input.qtyBase) || input.qtyBase <= 0) throw badRequest('INVALID_QUANTITY', 'Sale quantity must be a positive whole number of base units')
  const eligible = listEligibleLots(db, input.storeId, input.productId, input.businessDate)
  const byId = new Map(eligible.map((l) => [l.id, l]))
  const plan: SaleAllocation[] = []
  if (input.explicit && input.explicit.length > 0) {
    const seen = new Set<string>()
    let total = 0
    for (const entry of input.explicit) {
      if (!Number.isInteger(entry.qtyBase) || entry.qtyBase <= 0) throw badRequest('INVALID_QUANTITY', 'Each lot allocation must be a positive whole number of base units')
      if (seen.has(entry.lotId)) throw badRequest('DUPLICATE_LOT_ALLOCATION', 'A lot can appear only once in a sale line allocation')
      seen.add(entry.lotId)
      const lot = byId.get(entry.lotId)
      const raw = getLot(db, input.storeId, entry.lotId)
      if (!lot) {
        const recall = activeRecallForBatch(db, input.storeId, input.productId, raw.batch_no)
        const coldOpen = db
          .prepare(
            `SELECT 1 AS ok FROM temperature_excursion_lots el JOIN temperature_excursions e ON e.id = el.excursion_id AND e.store_id = el.store_id
             WHERE el.lot_id = ? AND el.disposition = 'pending' AND e.status = 'pending_review' LIMIT 1`,
          )
          .get(entry.lotId)
        const reason = raw.product_id !== input.productId ? 'LOT_PRODUCT_MISMATCH' : recall ? 'LOT_RECALLED' : raw.expiry_date < input.businessDate ? 'LOT_EXPIRED' : coldOpen ? 'LOT_UNDER_EXCURSION_REVIEW' : 'LOT_UNAVAILABLE'
        throw conflict(
          reason,
          reason === 'LOT_EXPIRED'
            ? 'This lot has expired and cannot be sold'
            : reason === 'LOT_RECALLED'
              ? 'This batch is recalled and cannot be sold'
              : reason === 'LOT_UNDER_EXCURSION_REVIEW'
                ? 'This lot is quarantined under an open temperature excursion and cannot be sold until a pharmacist resolves the review'
                : 'The selected lot is not eligible for sale',
          {
            lotId: entry.lotId,
            batchNo: raw.batch_no,
            expiryDate: raw.expiry_date,
          },
        )
      }
      if (entry.qtyBase > lot.saleable) {
        throw conflict('STOCK_CONFLICT', `Only ${lot.saleable} base units are available in batch ${lot.batch_no}`, {
          lotId: lot.id,
          batchNo: lot.batch_no,
          available: lot.saleable,
          requested: entry.qtyBase,
        })
      }
      plan.push({ lot, qtyBase: entry.qtyBase, mrpPaise: lot.mrp_paise, packSizeBase: lot.pack_size_base, unitCostMicros: lot.landed_cost_micros })
      total += entry.qtyBase
    }
    if (total !== input.qtyBase) throw badRequest('ALLOCATION_MISMATCH', 'Lot allocations must add up to the requested base quantity')
    return plan
  }
  let remaining = input.qtyBase
  for (const lot of eligible) {
    if (remaining <= 0) break
    const take = Math.min(remaining, lot.saleable)
    if (take > 0) {
      plan.push({ lot, qtyBase: take, mrpPaise: lot.mrp_paise, packSizeBase: lot.pack_size_base, unitCostMicros: lot.landed_cost_micros })
      remaining -= take
    }
  }
  if (remaining > 0) {
    throw conflict('INSUFFICIENT_STOCK', 'Not enough eligible saleable stock is available for this product', {
      productId: input.productId,
      requestedBase: input.qtyBase,
      shortfallBase: remaining,
      eligibleLots: eligible.map((l) => ({ lotId: l.id, batchNo: l.batch_no, saleable: l.saleable })),
    })
  }
  return plan
}

export interface CreateLotInput {
  storeId: string
  productId: string
  supplierId?: string | null
  purchaseId?: string | null
  purchaseLineId?: string | null
  batchNo: string
  expiryDate: string
  expiryPrecision?: 'day' | 'month'
  mrpPaise: number
  packSizeBase: number
  rack?: string | null
  landedCostMicros: number
  receivedBaseQty: number
  isOpening?: boolean
  createdBy: string
  now: Date
}

export function createLot(db: Db, input: CreateLotInput): LotRow {
  if (!input.batchNo?.trim()) throw badRequest('VALIDATION_ERROR', 'Batch number is required')
  if (!Number.isInteger(input.receivedBaseQty) || input.receivedBaseQty <= 0) throw badRequest('INVALID_QUANTITY', 'Received quantity must be a positive whole number of base units')
  if (!Number.isInteger(input.mrpPaise) || input.mrpPaise < 0) throw badRequest('INVALID_MRP', 'MRP must be a non-negative integer paise amount')
  if (!Number.isInteger(input.packSizeBase) || input.packSizeBase <= 0) throw badRequest('INVALID_PACK', 'Pack size must be a positive integer')
  if (!Number.isInteger(input.landedCostMicros) || input.landedCostMicros < 0) throw badRequest('INVALID_COST', 'Landed cost must be non-negative')
  const expiryPrecision = input.expiryPrecision ?? 'day'
  if (expiryPrecision !== 'day' && expiryPrecision !== 'month') throw badRequest('INVALID_EXPIRY_PRECISION', 'Expiry precision must be day or month')
  let expiryDate: string
  try {
    // Month-only labels are interpreted conservatively as the last day of the
    // month (e.g. 2027-02 -> 2027-02-28); day labels must be real dates.
    expiryDate = normalizeExpiry(String(input.expiryDate ?? ''), expiryPrecision)
  } catch (error) {
    throw badRequest('INVALID_EXPIRY', (error as Error).message)
  }
  const product = getProduct(db, input.storeId, input.productId)
  if (product.pack_size_base !== input.packSizeBase) {
    throw conflict('PACK_CHANGED', 'Product pack configuration differs from the stock lot; create a new product variant or controlled migration')
  }
  const id = newId()
  db.prepare(
    `INSERT INTO lots(id, store_id, product_id, supplier_id, purchase_id, purchase_line_id, batch_no, expiry_date, expiry_precision, mrp_paise, pack_size_base, rack, landed_cost_micros, received_base_qty, is_opening, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.storeId,
    input.productId,
    input.supplierId ?? null,
    input.purchaseId ?? null,
    input.purchaseLineId ?? null,
    input.batchNo.trim(),
    expiryDate,
    expiryPrecision,
    input.mrpPaise,
    input.packSizeBase,
    input.rack ?? product.default_rack ?? null,
    input.landedCostMicros,
    input.receivedBaseQty,
    input.isOpening ? 1 : 0,
    input.createdBy,
    input.now.toISOString(),
  )
  return getLot(db, input.storeId, id)
}

/** Current business date is read from context in callers; this helper records a diagnostic summary. */
export function inventoryDiagnostics(ctx: ServiceContext): { saleableUnits: number; lotCount: number; negativeLots: number } {
  const summary = ctx.db
    .prepare(
      `SELECT COUNT(DISTINCT lot_id) AS lotCount,
              COALESCE(SUM(CASE WHEN state = 'saleable' THEN qty_delta ELSE 0 END), 0) AS saleableUnits
       FROM stock_movements WHERE store_id = ?`,
    )
    .get(ctx.actor.storeId) as { lotCount: number; saleableUnits: number }
  const negatives = ctx.db
    .prepare("SELECT COUNT(*) AS c FROM (SELECT lot_id FROM stock_movements WHERE store_id = ? GROUP BY lot_id, state HAVING SUM(qty_delta) < 0)")
    .get(ctx.actor.storeId) as { c: number }
  return { saleableUnits: Number(summary.saleableUnits ?? 0), lotCount: Number(summary.lotCount ?? 0), negativeLots: Number(negatives.c ?? 0) }
}
