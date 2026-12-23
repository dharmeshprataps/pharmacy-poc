/**
 * Inventory operations service: lots/ledger views, racks, quarantine, recalls
 * and trace-back, stock counts + approved adjustments, reservations.
 *
 * All stock changes go through inventory-core.appendStockMovement /
 * moveStockState so the stock_movements table stays append-only and balances
 * are always derived from the ledger. Nothing here updates a quantity in place.
 */
import type { Db } from '../db'
import { fromJson, newId, pagination, withImmediate } from '../db'
import type { ServiceContext } from '../context'
import { assertPermission, businessDate } from '../context'
import { badRequest, conflict, forbidden, notFound } from '../../shared/errors'
import { isIsoDate } from '../../shared/dates'
import { roundHalfUp } from '../../shared/money'
import { writeAudit } from '../audit'
import {
  STOCK_STATES,
  activeRecallForBatch,
  appendStockMovement,
  getLot,
  getProduct,
  lotBalances,
  moveStockState,
  saleableBalance,
  stockStateBalance,
  type LotRow,
  type ProductRow,
  type StockState,
} from './inventory-core'
import { genericQuarantineBlock, getQuarantineHoldSummary, holdDetails, lotHasPendingExcursion, pendingExcursionIds } from './quarantine-holds'

function clean(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null
  const trimmed = String(value).trim()
  return trimmed === '' ? null : trimmed
}

function requireText(value: unknown, field: string, max: number): string {
  const s = String(value ?? '').trim()
  if (!s) throw badRequest('VALIDATION_ERROR', `${field} is required`)
  if (s.length > max) throw badRequest('VALIDATION_ERROR', `${field} must be at most ${max} characters`)
  return s
}

function requirePositiveInt(value: unknown, field = 'qtyBase'): number {
  if (!Number.isInteger(value) || (value as number) <= 0 || (value as number) > 10_000_000) {
    throw badRequest('INVALID_QUANTITY', `${field} must be a positive whole number of base units`)
  }
  return value as number
}

function emptyBalances(): Record<StockState, number> {
  return { saleable: 0, reserved: 0, quarantined: 0, expired: 0, recalled: 0, returned: 0, disposed: 0, in_transit: 0 }
}

function asState(value: unknown): StockState {
  if (!STOCK_STATES.includes(value as StockState)) throw badRequest('INVALID_STOCK_STATE', `state must be one of: ${STOCK_STATES.join(', ')}`)
  return value as StockState
}

function effectiveRack(lot: Pick<LotRow, 'rack'>, product: Pick<ProductRow, 'default_rack'>): string | null {
  return clean(lot.rack) ?? clean(product.default_rack)
}

function movementCount(db: Db, lotId: string): number {
  return Number((db.prepare('SELECT COUNT(*) AS c FROM stock_movements WHERE lot_id = ?').get(lotId) as { c: number }).c)
}

// ---------------------------------------------------------------------------
// Lot views
// ---------------------------------------------------------------------------

export interface LotView {
  id: string
  productId: string
  product: {
    id: string
    skuCode: string
    name: string
    strength: string | null
    dosageForm: string | null
    packLabel: string
    packSizeBase: number
    baseUnitLabel: string
    defaultRack: string | null
    status: string
    barcode: string | null
  }
  batchNo: string
  expiryDate: string
  expiryPrecision: 'day' | 'month'
  mrpPaise: number
  packSizeBase: number
  landedCostMicros: number
  rack: string | null
  productRack: string | null
  rackDisplay: string
  supplierId: string | null
  purchaseId: string | null
  purchaseLineId: string | null
  receivedBaseQty: number
  isOpening: boolean
  createdBy: string | null
  createdAt: string
  balances: Record<StockState, number>
  totalBase: number
  saleableBase: number
  saleableValuePaise: number
  totalValuePaise: number
}

function mapLotRow(row: LotRow & { product: ProductRow }, balances: Record<StockState, number>): LotView {
  const totalBase = Object.values(balances).reduce((a, b) => a + b, 0)
  const rack = effectiveRack(row, row.product)
  return {
    id: row.id,
    productId: row.product_id,
    product: {
      id: row.product.id,
      skuCode: row.product.sku_code,
      name: row.product.name,
      strength: row.product.strength,
      dosageForm: row.product.dosage_form,
      packLabel: row.product.pack_label,
      packSizeBase: row.product.pack_size_base,
      baseUnitLabel: row.product.base_unit_label,
      defaultRack: row.product.default_rack,
      status: row.product.status,
      barcode: row.product.barcode,
    },
    batchNo: row.batch_no,
    expiryDate: row.expiry_date,
    expiryPrecision: row.expiry_precision,
    mrpPaise: row.mrp_paise,
    packSizeBase: row.pack_size_base,
    landedCostMicros: row.landed_cost_micros,
    rack: row.rack,
    productRack: row.product.default_rack,
    rackDisplay: rack ?? 'Unassigned',
    supplierId: row.supplier_id,
    purchaseId: row.purchase_id,
    purchaseLineId: row.purchase_line_id,
    receivedBaseQty: row.received_base_qty,
    isOpening: Boolean(row.is_opening),
    createdBy: row.created_by,
    createdAt: row.created_at,
    balances,
    totalBase,
    saleableBase: balances.saleable,
    saleableValuePaise: roundHalfUp(row.landed_cost_micros * balances.saleable, 1_000_000),
    totalValuePaise: roundHalfUp(row.landed_cost_micros * totalBase, 1_000_000),
  }
}

function getLotView(ctx: ServiceContext, lotId: string): LotView {
  const lot = getLot(ctx.db, ctx.actor.storeId, lotId)
  const product = getProduct(ctx.db, ctx.actor.storeId, lot.product_id)
  return mapLotRow({ ...lot, product }, lotBalances(ctx.db, lot.id))
}

// ---------------------------------------------------------------------------
// Racks (INV-04)
// ---------------------------------------------------------------------------

export interface RackView {
  rack: string
  unassigned: boolean
  lotCount: number
  productCount: number
  saleableBase: number
  totalBase: number
  sampleProducts: string[]
}

export function listRacks(ctx: ServiceContext, query: { q?: string } = {}): { items: RackView[]; total: number; unassignedLots: number; businessDate: string } {
  assertPermission(ctx, 'inventory.read')
  const bd = businessDate(ctx)
  const q = clean(query.q)?.toLowerCase() ?? null
  const rows = ctx.db
    .prepare(
      `SELECT COALESCE(NULLIF(TRIM(l.rack), ''), NULLIF(TRIM(p.default_rack), ''), 'Unassigned') AS rack_name,
              COUNT(DISTINCT l.id) AS lot_count,
              COUNT(DISTINCT l.product_id) AS product_count,
              COALESCE(SUM(CASE WHEN m.state = 'saleable' THEN m.qty_delta ELSE 0 END), 0) AS saleable_base,
              COALESCE(SUM(m.qty_delta), 0) AS total_base
       FROM lots l JOIN products p ON p.id = l.product_id AND p.store_id = l.store_id
       LEFT JOIN stock_movements m ON m.lot_id = l.id
       WHERE l.store_id = ?
       GROUP BY rack_name
       HAVING total_base > 0
       ORDER BY CASE WHEN rack_name = 'Unassigned' THEN 1 ELSE 0 END, rack_name COLLATE NOCASE ASC`,
    )
    .all(ctx.actor.storeId) as Array<{ rack_name: string; lot_count: number; product_count: number; saleable_base: number; total_base: number }>
  const names = ctx.db
    .prepare(
      `SELECT COALESCE(NULLIF(TRIM(l.rack), ''), NULLIF(TRIM(p.default_rack), ''), 'Unassigned') AS rack_name, p.name AS product_name
       FROM lots l JOIN products p ON p.id = l.product_id AND p.store_id = l.store_id
       WHERE l.store_id = ? GROUP BY rack_name, p.id ORDER BY p.name COLLATE NOCASE ASC`,
    )
    .all(ctx.actor.storeId) as Array<{ rack_name: string; product_name: string }>
  const sampleByRack = new Map<string, string[]>()
  for (const n of names) {
    const list = sampleByRack.get(n.rack_name) ?? []
    if (list.length < 5) list.push(n.product_name)
    sampleByRack.set(n.rack_name, list)
  }
  const all: RackView[] = rows.map((r) => ({
    rack: r.rack_name,
    unassigned: r.rack_name === 'Unassigned',
    lotCount: Number(r.lot_count ?? 0),
    productCount: Number(r.product_count ?? 0),
    saleableBase: Number(r.saleable_base ?? 0),
    totalBase: Number(r.total_base ?? 0),
    sampleProducts: sampleByRack.get(r.rack_name) ?? [],
  }))
  const items = q ? all.filter((r) => r.rack.toLowerCase().includes(q) || r.sampleProducts.some((p) => p.toLowerCase().includes(q))) : all
  return {
    items,
    total: items.length,
    unassignedLots: all.find((r) => r.unassigned)?.lotCount ?? 0,
    businessDate: bd,
  }
}

export function updateLotRack(
  ctx: ServiceContext,
  lotId: string,
  input: { rack: string | null | undefined; reason?: string | null },
): { lot: LotView; previousRack: string | null; previousRackDisplay: string; effectiveRack: string; stockMovementCreated: false; movementCount: number; message: string } {
  assertPermission(ctx, 'inventory.rack.update')
  return withImmediate(ctx.db, () => {
    const lot = getLot(ctx.db, ctx.actor.storeId, lotId)
    const product = getProduct(ctx.db, ctx.actor.storeId, lot.product_id)
    const beforeRack = effectiveRack(lot, product)
    const nextRack = clean(input.rack)
    if (nextRack !== null && nextRack.length > 40) throw badRequest('INVALID_RACK', 'Rack must be at most 40 characters')
    const beforeCount = movementCount(ctx.db, lotId)
    const now = ctx.now()
    ctx.db.prepare('UPDATE lots SET rack = ? WHERE id = ? AND store_id = ?').run(nextRack, lotId, ctx.actor.storeId)
    const updated = getLot(ctx.db, ctx.actor.storeId, lotId)
    const afterCount = movementCount(ctx.db, lotId)
    if (afterCount !== beforeCount) throw new Error('Internal invariant violated: rack change must not create stock movements')
    const effective = effectiveRack(updated, product)
    writeAudit(ctx.db, {
      storeId: ctx.actor.storeId,
      actorUserId: ctx.actor.userId,
      action: 'inventory.lot.rack_updated',
      entityType: 'lot',
      entityId: lotId,
      reason: clean(input.reason),
      before: { lotRack: lot.rack, productRack: product.default_rack, effectiveRack: beforeRack, movementCount: beforeCount },
      after: { lotRack: updated.rack, productRack: product.default_rack, effectiveRack: effective, movementCount: afterCount },
      metadata: { stockMovementCreated: false },
      now,
    })
    return {
      lot: mapLotRow({ ...updated, product }, lotBalances(ctx.db, lotId)),
      previousRack: beforeRack,
      previousRackDisplay: beforeRack ?? 'Unassigned',
      effectiveRack: effective ?? 'Unassigned',
      stockMovementCreated: false as const,
      movementCount: afterCount,
      message: 'Rack updated in place; no stock movement was created and historic documents are unchanged.',
    }
  })
}

// ---------------------------------------------------------------------------
// Inventory lots list and summary
// ---------------------------------------------------------------------------

export interface InventoryLotQuery {
  productId?: string
  rack?: string
  state?: string
  batch?: string
  q?: string
  includeZero?: boolean
  expiringBefore?: string
  limit?: number
  offset?: number
}

const BALANCE_COLUMNS: Array<{ state: StockState; alias: string }> = STOCK_STATES.map((state) => ({ state, alias: `b_${state}` }))

export function listInventoryLots(ctx: ServiceContext, query: InventoryLotQuery): {
  items: LotView[]
  total: number
  limit: number
  offset: number
  businessDate: string
  filters: Record<string, unknown>
  totals: { saleableBase: number; totalBase: number; saleableValuePaise: number }
} {
  assertPermission(ctx, 'inventory.read')
  const bd = businessDate(ctx)
  const { limit, offset } = pagination({ limit: query.limit, offset: query.offset })
  const where: string[] = ['l.store_id = ?']
  const params: unknown[] = [ctx.actor.storeId]
  if (query.productId) {
    where.push('l.product_id = ?')
    params.push(query.productId)
  }
  if (query.batch) {
    where.push('lower(l.batch_no) = lower(?)')
    params.push(query.batch.trim())
  }
  if (query.rack && query.rack.trim()) {
    where.push("upper(COALESCE(NULLIF(TRIM(l.rack), ''), NULLIF(TRIM(p.default_rack), ''), 'Unassigned')) = upper(?)")
    params.push(query.rack.trim())
  }
  if (query.q && query.q.trim()) {
    const pattern = `%${query.q.trim().toLowerCase().replace(/[\\%_]/g, (m) => `\\${m}`)}%`
    where.push(
      `(lower(p.name) LIKE ? ESCAPE '\\' OR lower(p.sku_code) LIKE ? ESCAPE '\\' OR lower(COALESCE(p.barcode, '')) LIKE ? ESCAPE '\\'
        OR lower(l.batch_no) LIKE ? ESCAPE '\\' OR lower(COALESCE(l.rack, '')) LIKE ? ESCAPE '\\' OR lower(COALESCE(p.default_rack, '')) LIKE ? ESCAPE '\\')`,
    )
    params.push(pattern, pattern, pattern, pattern, pattern, pattern)
  }
  if (query.expiringBefore) {
    if (!isIsoDate(query.expiringBefore)) throw badRequest('VALIDATION_ERROR', 'expiringBefore must be a real ISO date (YYYY-MM-DD)')
    where.push('l.expiry_date <= ?')
    params.push(query.expiringBefore)
  }
  const stateFilter = query.state ? asState(query.state) : null
  const sumExpr = (state: StockState) => `COALESCE(SUM(CASE WHEN m.state = '${state}' THEN m.qty_delta ELSE 0 END), 0)`
  const having: string[] = []
  if (stateFilter) having.push(`${sumExpr(stateFilter)} > 0`)
  else if (!query.includeZero) having.push('COALESCE(SUM(m.qty_delta), 0) > 0')
  const havingSql = having.length ? `HAVING ${having.join(' AND ')}` : ''
  const whereSql = where.join(' AND ')
  const total = Number(
    (
      ctx.db
        .prepare(`SELECT COUNT(*) AS c FROM (SELECT l.id FROM lots l JOIN products p ON p.id = l.product_id AND p.store_id = l.store_id LEFT JOIN stock_movements m ON m.lot_id = l.id WHERE ${whereSql} GROUP BY l.id ${havingSql})`)
        .get(...(params as never[])) as { c: number }
    ).c,
  )
  const balanceSelect = BALANCE_COLUMNS.map((c) => `${sumExpr(c.state)} AS ${c.alias}`).join(', ')
  const rows = ctx.db
    .prepare(
      `SELECT l.*, ${balanceSelect}, COALESCE(SUM(m.qty_delta), 0) AS b_total
       FROM lots l JOIN products p ON p.id = l.product_id AND p.store_id = l.store_id
       LEFT JOIN stock_movements m ON m.lot_id = l.id
       WHERE ${whereSql} GROUP BY l.id ${havingSql}
       ORDER BY p.name COLLATE NOCASE ASC, l.expiry_date ASC, l.created_at ASC, l.id ASC LIMIT ? OFFSET ?`,
    )
    .all(...(params as never[]), limit, offset) as unknown as Array<LotRow & { product_name: string } & Record<string, number>>
  const productCache = new Map<string, ProductRow>()
  const items: LotView[] = []
  for (const raw of rows) {
    let product = productCache.get(raw.product_id)
    if (!product) {
      product = getProduct(ctx.db, ctx.actor.storeId, raw.product_id)
      productCache.set(raw.product_id, product)
    }
    const balances = emptyBalances()
    for (const c of BALANCE_COLUMNS) balances[c.state] = Number(raw[c.alias] ?? 0)
    items.push(mapLotRow({ ...raw, product }, balances))
  }
  const totals = items.reduce(
    (acc, item) => {
      acc.saleableBase += item.saleableBase
      acc.totalBase += item.totalBase
      acc.saleableValuePaise += item.saleableValuePaise
      return acc
    },
    { saleableBase: 0, totalBase: 0, saleableValuePaise: 0 },
  )
  return {
    items,
    total,
    limit,
    offset,
    businessDate: bd,
    filters: {
      productId: query.productId ?? null,
      rack: query.rack ?? null,
      state: stateFilter,
      batch: query.batch ?? null,
      q: query.q ?? null,
      includeZero: Boolean(query.includeZero),
      expiringBefore: query.expiringBefore ?? null,
    },
    totals,
  }
}

export interface InventorySummary {
  businessDate: string
  generatedAt: string
  byState: Array<{ state: StockState; qtyBase: number; valuePaise: number }>
  totals: { qtyBase: number; valuePaise: number; saleableQtyBase: number; saleableValuePaise: number; lotCount: number; productCount: number }
  expiring: { expiredLots: number; within30DaysLots: number; within60DaysLots: number; within90DaysLots: number }
}

export function getInventorySummary(ctx: ServiceContext): InventorySummary {
  assertPermission(ctx, 'inventory.read')
  const bd = businessDate(ctx)
  const now = ctx.now()
  const rows = ctx.db
    .prepare(
      `SELECT l.id AS lot_id, l.product_id, l.landed_cost_micros, l.expiry_date, m.state AS state, SUM(m.qty_delta) AS qty
       FROM lots l JOIN stock_movements m ON m.lot_id = l.id AND m.store_id = l.store_id
       WHERE l.store_id = ? GROUP BY l.id, m.state`,
    )
    .all(ctx.actor.storeId) as Array<{ lot_id: string; product_id: string; landed_cost_micros: number; expiry_date: string; state: StockState; qty: number }>
  const stateQty = emptyBalances()
  const stateValue = emptyBalances()
  const lotsWithStock = new Set<string>()
  const productsWithStock = new Set<string>()
  const lotSaleable = new Map<string, { qty: number; expiry: string }>()
  for (const row of rows) {
    const qty = Number(row.qty ?? 0)
    if (qty === 0) continue
    stateQty[row.state] += qty
    stateValue[row.state] += roundHalfUp(row.landed_cost_micros * qty, 1_000_000)
    lotsWithStock.add(row.lot_id)
    productsWithStock.add(row.product_id)
    if (row.state === 'saleable') {
      const existing = lotSaleable.get(row.lot_id)
      if (existing) existing.qty += qty
      else lotSaleable.set(row.lot_id, { qty, expiry: row.expiry_date })
    }
  }
  const addDays = (iso: string, days: number): string => {
    const [y, m, d] = iso.split('-').map(Number)
    const dt = new Date(Date.UTC(y, m - 1, d))
    dt.setUTCDate(dt.getUTCDate() + days)
    return dt.toISOString().slice(0, 10)
  }
  const d30 = addDays(bd, 30)
  const d60 = addDays(bd, 60)
  const d90 = addDays(bd, 90)
  let expiredLots = 0
  let within30 = 0
  let within60 = 0
  let within90 = 0
  for (const lot of lotSaleable.values()) {
    if (lot.qty <= 0) continue
    if (lot.expiry < bd) expiredLots += 1
    else if (lot.expiry <= d30) within30 += 1
    else if (lot.expiry <= d60) within60 += 1
    else if (lot.expiry <= d90) within90 += 1
  }
  const byState = STOCK_STATES.map((state) => ({ state, qtyBase: stateQty[state], valuePaise: stateValue[state] }))
  const totalQty = byState.reduce((a, b) => a + b.qtyBase, 0)
  const totalValue = byState.reduce((a, b) => a + b.valuePaise, 0)
  return {
    businessDate: bd,
    generatedAt: now.toISOString(),
    byState,
    totals: {
      qtyBase: totalQty,
      valuePaise: totalValue,
      saleableQtyBase: stateQty.saleable,
      saleableValuePaise: stateValue.saleable,
      lotCount: lotsWithStock.size,
      productCount: productsWithStock.size,
    },
    expiring: { expiredLots, within30DaysLots: within30, within60DaysLots: within60, within90DaysLots: within90 },
  }
}

// ---------------------------------------------------------------------------
// Quarantine (INV-02 / INV-06)
// ---------------------------------------------------------------------------

export function quarantineLot(
  ctx: ServiceContext,
  lotId: string,
  input: { qtyBase: number; reason: string },
): { lotId: string; qtyBase: number; reason: string; movementGroupId: string; balances: Record<StockState, number>; lot: LotView } {
  assertPermission(ctx, 'inventory.quarantine')
  return withImmediate(ctx.db, () => {
    const lot = getLot(ctx.db, ctx.actor.storeId, lotId)
    const qtyBase = requirePositiveInt(input.qtyBase)
    const reason = requireText(input.reason, 'reason', 300)
    const bd = businessDate(ctx)
    const now = ctx.now()
    const before = lotBalances(ctx.db, lotId)
    const movementGroupId = moveStockState(ctx.db, {
      storeId: ctx.actor.storeId,
      lotId,
      productId: lot.product_id,
      type: 'quarantine',
      sourceType: 'quarantine',
      sourceId: null,
      reason,
      actorUserId: ctx.actor.userId,
      businessDate: bd,
      now,
      qtyBase,
      from: 'saleable',
      to: 'quarantined',
    })
    const after = lotBalances(ctx.db, lotId)
    writeAudit(ctx.db, {
      storeId: ctx.actor.storeId,
      actorUserId: ctx.actor.userId,
      action: 'inventory.lot.quarantined',
      entityType: 'lot',
      entityId: lotId,
      reason,
      before: { balances: before },
      after: { balances: after, qtyBase, movementGroupId },
      now,
    })
    return { lotId, qtyBase, reason, movementGroupId, balances: after, lot: getLotView(ctx, lotId) }
  })
}

/** Release quarantined stock back to saleable. Only owner or pharmacist (INV-02). */
export function releaseQuarantinedLot(
  ctx: ServiceContext,
  lotId: string,
  input: { qtyBase: number; reason: string },
): { lotId: string; qtyBase: number; reason: string; movementGroupId: string; balances: Record<StockState, number>; lot: LotView } {
  assertPermission(ctx, 'inventory.quarantine')
  if (!ctx.actor.roles.includes('owner') && !ctx.actor.roles.includes('pharmacist')) {
    throw forbidden('Releasing quarantined stock requires an owner or pharmacist')
  }
  return withImmediate(ctx.db, () => {
    const lot = getLot(ctx.db, ctx.actor.storeId, lotId)
    const qtyBase = requirePositiveInt(input.qtyBase)
    const reason = requireText(input.reason, 'reason', 300)
    const bd = businessDate(ctx)
    const now = ctx.now()
    // INV-08 pooled-quarantine holds: a manual release may only consume FREE quarantine.
    // Pending excursion qty and supplier-return-disposition qty are held for the review /
    // supplier-return flow; supplier-return draft holds are also protected (pre-existing bypass).
    const hold = getQuarantineHoldSummary(ctx.db, ctx.actor.storeId, lotId)
    // Only FREE quarantine may be released. Pending excursion qty, supplier-return-disposition qty
    // and supplier-return draft holds stay in quarantine (releasing free qty that is not held is
    // allowed even while a review is open; anything beyond free is refused).
    if (hold.hasAnyHold && qtyBase > hold.freeQtyBase) {
      throw conflict('QUARANTINE_HELD_BY_EXCURSION', `Only ${hold.freeQtyBase} free quarantined base unit(s) can be released; the rest is held by supplier-return/excursion holds`, holdDetails(hold))
    }
    const before = lotBalances(ctx.db, lotId)
    const movementGroupId = moveStockState(ctx.db, {
      storeId: ctx.actor.storeId,
      lotId,
      productId: lot.product_id,
      type: 'quarantine_release',
      sourceType: 'quarantine_release',
      sourceId: null,
      reason,
      actorUserId: ctx.actor.userId,
      businessDate: bd,
      now,
      qtyBase,
      from: 'quarantined',
      to: 'saleable',
    })
    const after = lotBalances(ctx.db, lotId)
    writeAudit(ctx.db, {
      storeId: ctx.actor.storeId,
      actorUserId: ctx.actor.userId,
      action: 'inventory.lot.quarantine_released',
      entityType: 'lot',
      entityId: lotId,
      reason,
      before: { balances: before },
      after: { balances: after, qtyBase, movementGroupId, holdsAtRelease: holdDetails(hold), freeQtyBase: hold.freeQtyBase },
      now,
    })
    return { lotId, qtyBase, reason, movementGroupId, balances: after, lot: getLotView(ctx, lotId) }
  })
}

// ---------------------------------------------------------------------------
// Recalls and trace-back (INV-06)
// ---------------------------------------------------------------------------

export interface RecallRow {
  id: string
  store_id: string
  product_id: string
  batch_no: string
  reason: string
  source: string | null
  recalled_at: string
  recalled_by: string
  status: 'active' | 'lifted'
  notes: string | null
  created_at: string
}

export interface RecallView {
  id: string
  productId: string
  batchNo: string
  reason: string
  source: string | null
  recalledAt: string
  recalledBy: string
  status: 'active' | 'lifted'
  notes: string | null
  createdAt: string
}

function mapRecall(row: RecallRow): RecallView {
  return {
    id: row.id,
    productId: row.product_id,
    batchNo: row.batch_no,
    reason: row.reason,
    source: row.source,
    recalledAt: row.recalled_at,
    recalledBy: row.recalled_by,
    status: row.status,
    notes: row.notes,
    createdAt: row.created_at,
  }
}

export function createRecall(
  ctx: ServiceContext,
  input: { productId: string; batchNo: string; reason: string; source?: string | null; notes?: string | null },
): { recall: RecallView; movedLots: Array<{ lotId: string; batchNo: string; expiryDate: string; qtyBase: number; movementGroupId: string }>; totalMovedBase: number; remainingSaleableForBatch: number } {
  assertPermission(ctx, 'inventory.recall.manage')
  return withImmediate(ctx.db, () => {
    const product = getProduct(ctx.db, ctx.actor.storeId, input.productId)
    const batchNo = requireText(input.batchNo, 'batchNo', 80)
    const reason = requireText(input.reason, 'reason', 500)
    const source = clean(input.source)
    const notes = clean(input.notes)
    const now = ctx.now()
    const bd = businessDate(ctx)
    const existing = ctx.db
      .prepare("SELECT * FROM recalls WHERE store_id = ? AND product_id = ? AND lower(batch_no) = lower(?) AND status = 'active' LIMIT 1")
      .get(ctx.actor.storeId, product.id, batchNo) as RecallRow | undefined
    if (existing) {
      throw conflict('RECALL_EXISTS', `An active recall already exists for batch ${batchNo} of this product`, { recallId: existing.id, batchNo })
    }
    const id = newId()
    ctx.db
      .prepare(
        `INSERT INTO recalls(id, store_id, product_id, batch_no, reason, source, recalled_at, recalled_by, status, notes, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
      )
      .run(id, ctx.actor.storeId, product.id, batchNo, reason, source, now.toISOString(), ctx.actor.userId, notes, now.toISOString())
    const lots = ctx.db
      .prepare('SELECT * FROM lots WHERE store_id = ? AND product_id = ? AND lower(batch_no) = lower(?) ORDER BY expiry_date ASC, created_at ASC, id ASC')
      .all(ctx.actor.storeId, product.id, batchNo) as unknown as LotRow[]
    const movedLots: Array<{ lotId: string; batchNo: string; expiryDate: string; qtyBase: number; movementGroupId: string }> = []
    for (const lot of lots) {
      const available = saleableBalance(ctx.db, lot.id)
      if (available <= 0) continue
      const movementGroupId = moveStockState(ctx.db, {
        storeId: ctx.actor.storeId,
        lotId: lot.id,
        productId: lot.product_id,
        type: 'recall',
        sourceType: 'recall',
        sourceId: id,
        reason,
        actorUserId: ctx.actor.userId,
        businessDate: bd,
        now,
        qtyBase: available,
        from: 'saleable',
        to: 'recalled',
      })
      movedLots.push({ lotId: lot.id, batchNo: lot.batch_no, expiryDate: lot.expiry_date, qtyBase: available, movementGroupId })
    }
    writeAudit(ctx.db, {
      storeId: ctx.actor.storeId,
      actorUserId: ctx.actor.userId,
      action: 'inventory.recall.created',
      entityType: 'recall',
      entityId: id,
      reason,
      after: { recall: { productId: product.id, batchNo, reason, source, notes }, movedLots, totalMovedBase: movedLots.reduce((a, b) => a + b.qtyBase, 0) },
      now,
    })
    // A new recall immediately expires active holds on this batch and moves the held
    // units to `recalled` (never saleable); customer-request readiness is reconciled.
    expireStaleReservations(ctx, { now, reason: 'Lot batch recalled' })
    const remaining = (
      ctx.db
        .prepare(
          `SELECT COALESCE(SUM(m.qty_delta), 0) AS qty FROM lots l JOIN stock_movements m ON m.lot_id = l.id
           WHERE l.store_id = ? AND l.product_id = ? AND lower(l.batch_no) = lower(?) AND m.state = 'saleable'`,
        )
        .get(ctx.actor.storeId, product.id, batchNo) as { qty: number }
    ).qty
    return {
      recall: mapRecall(ctx.db.prepare('SELECT * FROM recalls WHERE id = ?').get(id) as unknown as RecallRow),
      movedLots,
      totalMovedBase: movedLots.reduce((a, b) => a + b.qtyBase, 0),
      remainingSaleableForBatch: Number(remaining ?? 0),
    }
  })
}

export interface RecallListQuery {
  productId?: string
  batchNo?: string
  status?: 'active' | 'lifted'
  limit?: number
  offset?: number
}

export function listRecalls(ctx: ServiceContext, query: RecallListQuery = {}): { items: Array<RecallView & { product: { id: string; skuCode: string; name: string; strength: string | null; packLabel: string } | null }>; total: number; limit: number; offset: number } {
  assertPermission(ctx, 'inventory.read')
  const { limit, offset } = pagination({ limit: query.limit, offset: query.offset })
  const where: string[] = ['r.store_id = ?']
  const params: unknown[] = [ctx.actor.storeId]
  if (query.productId) {
    where.push('r.product_id = ?')
    params.push(query.productId)
  }
  if (query.batchNo) {
    where.push('lower(r.batch_no) = lower(?)')
    params.push(query.batchNo.trim())
  }
  if (query.status) {
    where.push('r.status = ?')
    params.push(query.status)
  }
  const whereSql = where.join(' AND ')
  const total = Number((ctx.db.prepare(`SELECT COUNT(*) AS c FROM recalls r WHERE ${whereSql}`).get(...(params as never[])) as { c: number }).c)
  const rows = ctx.db
    .prepare(
      `SELECT r.*, p.sku_code AS p_sku, p.name AS p_name, p.strength AS p_strength, p.pack_label AS p_pack, p.status AS p_status
       FROM recalls r LEFT JOIN products p ON p.id = r.product_id AND p.store_id = r.store_id
       WHERE ${whereSql} ORDER BY r.recalled_at DESC, r.id DESC LIMIT ? OFFSET ?`,
    )
    .all(...(params as never[]), limit, offset) as unknown as Array<RecallRow & { p_sku: string | null; p_name: string | null; p_strength: string | null; p_pack: string | null; p_status: string | null }>
  return {
    items: rows.map((r) => ({
      ...mapRecall(r),
      product: r.p_sku
        ? { id: r.product_id, skuCode: r.p_sku, name: r.p_name ?? '', strength: r.p_strength, packLabel: r.p_pack ?? '' }
        : null,
    })),
    total,
    limit,
    offset,
  }
}

export interface RecallTrace {
  recall: RecallView
  product: { id: string; skuCode: string; name: string; strength: string | null; dosageForm: string | null; packLabel: string; packSizeBase: number; manufacturer: string | null; status: string }
  lots: Array<{
    id: string
    batchNo: string
    expiryDate: string
    expiryPrecision: 'day' | 'month'
    mrpPaise: number
    packSizeBase: number
    landedCostMicros: number
    rack: string | null
    rackDisplay: string
    supplierId: string | null
    purchaseId: string | null
    purchaseLineId: string | null
    receivedBaseQty: number
    isOpening: boolean
    createdAt: string
    balances: Record<StockState, number>
    totalBase: number
    remainingQty: number
    recalledQty: number
    soldQtyBase: number
    saleableQty: number
  }>
  sourcePurchases: Array<{
    id: string
    invoiceNo: string
    invoiceDate: string
    status: string
    supplierId: string
    supplierCode: string | null
    supplierName: string | null
    postedAt: string | null
    totalPaise: number
    linkedLotIds: string[]
    lines: Array<{
      id: string
      lotId: string | null
      lineNo: number
      batchNo: string | null
      expiryDate: string | null
      qtyUnits: number
      freeUnits: number
      acceptedUnits: number
      acceptedBase: number
      unitCode: string | null
      mrpPaise: number
      ptrPaise: number
      lineTotalPaise: number
    }>
  }>
  relatedSales: Array<{
    saleId: string
    invoiceNo: string
    businessDate: string
    soldAt: string
    status: string
    saleLineId: string
    saleLineLotId: string
    lotId: string
    batchNo: string
    qtyBase: number
    customer: { id: string | null; name: string | null; phone: string | null }
    customerDataMinimized: true
  }>
  summary: {
    lotCount: number
    sourcePurchaseCount: number
    relatedSaleCount: number
    totalReceivedBase: number
    totalSoldBase: number
    totalRecalledBase: number
    totalOtherStateBase: number
    totalRemainingBase: number
    affectedLotIds: string[]
  }
  generatedAt: string
  notice: string
}

export function traceRecall(ctx: ServiceContext, recallId: string): RecallTrace {
  assertPermission(ctx, 'inventory.read')
  const recall = ctx.db.prepare('SELECT * FROM recalls WHERE id = ? AND store_id = ?').get(recallId, ctx.actor.storeId) as RecallRow | undefined
  if (!recall) throw notFound('Recall')
  const product = getProduct(ctx.db, ctx.actor.storeId, recall.product_id)
  const lots = ctx.db
    .prepare('SELECT * FROM lots WHERE store_id = ? AND product_id = ? AND lower(batch_no) = lower(?) ORDER BY expiry_date ASC, created_at ASC, id ASC')
    .all(ctx.actor.storeId, product.id, recall.batch_no) as unknown as LotRow[]
  const lotIds = lots.map((l) => l.id)
  const lotIdSet = new Set(lotIds)
  const saleRows = ctx.db
    .prepare(
      `SELECT sll.id AS sll_id, sll.sale_id, sll.sale_line_id, sll.lot_id, sll.qty_base, sll.batch_snapshot,
              s.invoice_no, s.business_date, s.sold_at, s.status AS sale_status, s.customer_id, s.customer_snapshot_json,
              sl.schedule AS sale_schedule
       FROM sale_line_lots sll
       JOIN sales s ON s.id = sll.sale_id
       JOIN sale_lines sl ON sl.id = sll.sale_line_id
       WHERE s.store_id = ? AND sll.product_id = ? AND (sll.lot_id IN (SELECT id FROM lots WHERE store_id = ? AND product_id = ? AND lower(batch_no) = lower(?)) OR lower(COALESCE(sll.batch_snapshot, '')) = lower(?))
       ORDER BY s.business_date ASC, s.sold_at ASC, sll.id ASC`,
    )
    .all(ctx.actor.storeId, product.id, ctx.actor.storeId, product.id, recall.batch_no, recall.batch_no) as Array<{
    sll_id: string
    sale_id: string
    sale_line_id: string
    lot_id: string
    qty_base: number
    batch_snapshot: string | null
    invoice_no: string
    business_date: string
    sold_at: string
    sale_status: string
    customer_id: string | null
    customer_snapshot_json: string
    sale_schedule: string | null
  }>
  // Only include sale allocations tied to the affected lots or the affected batch.
  const soldByLot = new Map<string, number>()
  const relatedSales: RecallTrace['relatedSales'] = []
  for (const s of saleRows) {
    if (!lotIdSet.has(s.lot_id) && (s.batch_snapshot ?? '').toLowerCase() !== recall.batch_no.toLowerCase()) continue
    const snapshot = fromJson<Record<string, unknown>>(s.customer_snapshot_json, {})
    let name = clean(typeof snapshot.name === 'string' ? snapshot.name : typeof snapshot.customerName === 'string' ? snapshot.customerName : null)
    let phone = clean(typeof snapshot.phone === 'string' ? snapshot.phone : typeof snapshot.customerPhone === 'string' ? snapshot.customerPhone : null)
    if ((!name || !phone) && s.customer_id) {
      const customer = ctx.db.prepare('SELECT name, phone FROM customers WHERE id = ? AND store_id = ?').get(s.customer_id, ctx.actor.storeId) as
        | { name: string; phone: string | null }
        | undefined
      if (customer) {
        name = name ?? customer.name
        phone = phone ?? customer.phone
      }
    }
    soldByLot.set(s.lot_id, (soldByLot.get(s.lot_id) ?? 0) + Number(s.qty_base))
    relatedSales.push({
      saleId: s.sale_id,
      invoiceNo: s.invoice_no,
      businessDate: s.business_date,
      soldAt: s.sold_at,
      status: s.sale_status,
      saleLineId: s.sale_line_id,
      saleLineLotId: s.sll_id,
      lotId: s.lot_id,
      batchNo: s.batch_snapshot ?? recall.batch_no,
      qtyBase: Number(s.qty_base),
      customer: { id: s.customer_id, name, phone },
      customerDataMinimized: true as const,
    })
  }
  const purchaseIds = [...new Set(lots.map((l) => l.purchase_id).filter((p): p is string => Boolean(p)))]
  const sourcePurchases: RecallTrace['sourcePurchases'] = []
  if (purchaseIds.length > 0) {
    const placeholders = purchaseIds.map(() => '?').join(',')
    const purchases = ctx.db
      .prepare(
        `SELECT p.*, s.code AS supplier_code, s.name AS supplier_name FROM purchases p LEFT JOIN suppliers s ON s.id = p.supplier_id
         WHERE p.store_id = ? AND p.id IN (${placeholders}) ORDER BY p.invoice_date ASC, p.created_at ASC`,
      )
      .all(ctx.actor.storeId, ...purchaseIds) as Array<Record<string, unknown> & { id: string; supplier_id: string; supplier_code: string | null; supplier_name: string | null }>
    for (const purchase of purchases) {
      const purchaseLines = ctx.db
        .prepare(
          `SELECT pl.* FROM purchase_lines pl WHERE pl.purchase_id = ? AND pl.product_id = ? AND lower(COALESCE(pl.batch_no, '')) = lower(?) ORDER BY pl.line_no ASC`,
        )
        .all(purchase.id, product.id, recall.batch_no) as Array<Record<string, unknown>>
      const linkedLotIds = lots.filter((l) => l.purchase_id === purchase.id).map((l) => l.id)
      const linkedLineIds = new Set(lots.filter((l) => l.purchase_id === purchase.id && l.purchase_line_id).map((l) => l.purchase_line_id as string))
      sourcePurchases.push({
        id: purchase.id,
        invoiceNo: String(purchase.invoice_no),
        invoiceDate: String(purchase.invoice_date),
        status: String(purchase.status),
        supplierId: purchase.supplier_id,
        supplierCode: purchase.supplier_code,
        supplierName: purchase.supplier_name,
        postedAt: (purchase.posted_at as string | null) ?? null,
        totalPaise: Number(purchase.total_paise ?? 0),
        linkedLotIds,
        lines: purchaseLines.map((line) => ({
          id: String(line.id),
          lotId: lots.find((l) => l.purchase_line_id === line.id)?.id ?? (linkedLineIds.has(String(line.id)) ? lots.find((l) => l.purchase_line_id === line.id)?.id ?? null : null),
          lineNo: Number(line.line_no ?? 0),
          batchNo: (line.batch_no as string | null) ?? null,
          expiryDate: (line.expiry_date as string | null) ?? null,
          qtyUnits: Number(line.qty_units ?? 0),
          freeUnits: Number(line.free_units ?? 0),
          acceptedUnits: Number(line.accepted_units ?? 0),
          acceptedBase: Number(line.accepted_base ?? 0),
          unitCode: (line.unit_code as string | null) ?? null,
          mrpPaise: Number(line.mrp_paise ?? 0),
          ptrPaise: Number(line.ptr_paise ?? 0),
          lineTotalPaise: Number(line.line_total_paise ?? 0),
        })),
      })
    }
  }
  let totalRecalled = 0
  let totalOther = 0
  let totalRemaining = 0
  let totalReceived = 0
  const traceLots: RecallTrace['lots'] = lots.map((lot) => {
    const balances = lotBalances(ctx.db, lot.id)
    const totalBase = Object.values(balances).reduce((a, b) => a + b, 0)
    totalRecalled += balances.recalled
    totalOther += totalBase - balances.recalled
    totalRemaining += totalBase
    totalReceived += lot.received_base_qty
    return {
      id: lot.id,
      batchNo: lot.batch_no,
      expiryDate: lot.expiry_date,
      expiryPrecision: lot.expiry_precision,
      mrpPaise: lot.mrp_paise,
      packSizeBase: lot.pack_size_base,
      landedCostMicros: lot.landed_cost_micros,
      rack: lot.rack,
      rackDisplay: effectiveRack(lot, product) ?? 'Unassigned',
      supplierId: lot.supplier_id,
      purchaseId: lot.purchase_id,
      purchaseLineId: lot.purchase_line_id,
      receivedBaseQty: lot.received_base_qty,
      isOpening: Boolean(lot.is_opening),
      createdAt: lot.created_at,
      balances,
      totalBase,
      remainingQty: totalBase,
      recalledQty: balances.recalled,
      soldQtyBase: soldByLot.get(lot.id) ?? 0,
      saleableQty: balances.saleable,
    }
  })
  return {
    recall: mapRecall(recall),
    product: {
      id: product.id,
      skuCode: product.sku_code,
      name: product.name,
      strength: product.strength,
      dosageForm: product.dosage_form,
      packLabel: product.pack_label,
      packSizeBase: product.pack_size_base,
      manufacturer: product.manufacturer,
      status: product.status,
    },
    lots: traceLots,
    sourcePurchases,
    relatedSales,
    summary: {
      lotCount: traceLots.length,
      sourcePurchaseCount: sourcePurchases.length,
      relatedSaleCount: relatedSales.length,
      totalReceivedBase: totalReceived,
      totalSoldBase: relatedSales.reduce((a, b) => a + b.qtyBase, 0),
      totalRecalledBase: totalRecalled,
      totalOtherStateBase: totalOther,
      totalRemainingBase: totalRemaining,
      affectedLotIds: lotIds,
    },
    generatedAt: ctx.now().toISOString(),
    notice: 'Trace is limited to the recalled product + batch. Customer data is minimised to name and phone; no prescription or address details are included.',
  }
}

// ---------------------------------------------------------------------------
// Stock counts (INV-05)
// ---------------------------------------------------------------------------

export interface StockCountRow {
  id: string
  store_id: string
  status: 'draft' | 'submitted' | 'approved' | 'cancelled'
  scope_type: 'product' | 'rack' | 'lot'
  rack: string | null
  product_id: string | null
  lot_id: string | null
  note: string | null
  reason: string | null
  created_by: string
  created_at: string
  submitted_by: string | null
  submitted_at: string | null
  approved_by: string | null
  approved_at: string | null
}

export interface StockCountLineRow {
  id: string
  count_id: string
  lot_id: string
  product_id: string
  expected_base: number
  observed_base: number
  variance_base: number
  note: string | null
}

export interface StockCountScopeInput {
  scopeType: 'product' | 'rack' | 'lot'
  productId?: string | null
  rack?: string | null
  lotId?: string | null
  note?: string | null
}

export interface StockCountLineView {
  id: string
  lotId: string
  productId: string
  expectedBase: number
  observedBase: number
  varianceBase: number
  note: string | null
  lot: {
    id: string
    batchNo: string
    expiryDate: string
    expiryPrecision: 'day' | 'month'
    mrpPaise: number
    landedCostMicros: number
    rack: string | null
    rackDisplay: string
  } | null
  product: { id: string; skuCode: string; name: string; strength: string | null; packLabel: string; packSizeBase: number } | null
  valuation: { beforePaise: number; afterPaise: number; deltaPaise: number } | null
}

export interface StockCountView {
  id: string
  status: StockCountRow['status']
  scopeType: 'product' | 'rack' | 'lot'
  rack: string | null
  productId: string | null
  lotId: string | null
  note: string | null
  reason: string | null
  createdBy: string
  createdAt: string
  submittedBy: string | null
  submittedAt: string | null
  approvedBy: string | null
  approvedAt: string | null
  lineCount: number
  varianceLineCount: number
  totalVarianceBase: number
  totalVarianceAbsBase: number
  valuation: { beforePaise: number; afterPaise: number; deltaPaise: number }
  lines: StockCountLineView[]
}

function getStockCountRow(ctx: ServiceContext, countId: string): StockCountRow {
  const row = ctx.db.prepare('SELECT * FROM stock_counts WHERE id = ? AND store_id = ?').get(countId, ctx.actor.storeId) as StockCountRow | undefined
  if (!row) throw notFound('Stock count')
  return row
}

function buildStockCountView(ctx: ServiceContext, count: StockCountRow): StockCountView {
  const lines = ctx.db.prepare('SELECT * FROM stock_count_lines WHERE count_id = ? ORDER BY lot_id ASC, id ASC').all(count.id) as unknown as StockCountLineRow[]
  let before = 0
  let after = 0
  let totalVarianceBase = 0
  let totalVarianceAbsBase = 0
  let varianceLineCount = 0
  const views: StockCountLineView[] = lines.map((line) => {
    const lot = ctx.db.prepare('SELECT * FROM lots WHERE id = ?').get(line.lot_id) as LotRow | undefined
    const product = ctx.db.prepare('SELECT * FROM products WHERE id = ?').get(line.product_id) as ProductRow | undefined
    const cost = lot?.landed_cost_micros ?? 0
    const beforePaise = roundHalfUp(cost * line.expected_base, 1_000_000)
    const afterPaise = roundHalfUp(cost * line.observed_base, 1_000_000)
    before += beforePaise
    after += afterPaise
    totalVarianceBase += line.variance_base
    totalVarianceAbsBase += Math.abs(line.variance_base)
    if (line.variance_base !== 0) varianceLineCount += 1
    return {
      id: line.id,
      lotId: line.lot_id,
      productId: line.product_id,
      expectedBase: line.expected_base,
      observedBase: line.observed_base,
      varianceBase: line.variance_base,
      note: line.note,
      lot: lot
        ? {
            id: lot.id,
            batchNo: lot.batch_no,
            expiryDate: lot.expiry_date,
            expiryPrecision: lot.expiry_precision,
            mrpPaise: lot.mrp_paise,
            landedCostMicros: lot.landed_cost_micros,
            rack: lot.rack,
            rackDisplay: lot.rack ?? product?.default_rack ?? 'Unassigned',
          }
        : null,
      product: product
        ? { id: product.id, skuCode: product.sku_code, name: product.name, strength: product.strength, packLabel: product.pack_label, packSizeBase: product.pack_size_base }
        : null,
      valuation: { beforePaise, afterPaise, deltaPaise: afterPaise - beforePaise },
    }
  })
  // Count sheets are presented in FEFO order (earliest expiry first) for the counter.
  views.sort(
    (a, b) =>
      (a.lot?.expiryDate ?? '').localeCompare(b.lot?.expiryDate ?? '') ||
      (a.lot?.batchNo ?? '').localeCompare(b.lot?.batchNo ?? '') ||
      a.lotId.localeCompare(b.lotId),
  )
  return {
    id: count.id,
    status: count.status,
    scopeType: count.scope_type,
    rack: count.rack,
    productId: count.product_id,
    lotId: count.lot_id,
    note: count.note,
    reason: count.reason,
    createdBy: count.created_by,
    createdAt: count.created_at,
    submittedBy: count.submitted_by,
    submittedAt: count.submitted_at,
    approvedBy: count.approved_by,
    approvedAt: count.approved_at,
    lineCount: views.length,
    varianceLineCount,
    totalVarianceBase,
    totalVarianceAbsBase,
    valuation: { beforePaise: before, afterPaise: after, deltaPaise: after - before },
    lines: views,
  }
}

function countScopeLots(ctx: ServiceContext, input: StockCountScopeInput): { lots: Array<{ lot: LotRow; product: ProductRow; expected: number }>; normalized: { scopeType: 'product' | 'rack' | 'lot'; productId: string | null; rack: string | null; lotId: string | null } } {
  const scopeType = input.scopeType
  if (!['product', 'rack', 'lot'].includes(scopeType)) throw badRequest('INVALID_COUNT_SCOPE', 'scopeType must be product, rack or lot')
  if (scopeType === 'lot') {
    const lotId = clean(input.lotId)
    if (!lotId) throw badRequest('VALIDATION_ERROR', 'lotId is required for a lot-scoped count')
    const lot = getLot(ctx.db, ctx.actor.storeId, lotId)
    if (input.productId && input.productId !== lot.product_id) throw badRequest('VALIDATION_ERROR', 'productId does not match the selected lot')
    const product = getProduct(ctx.db, ctx.actor.storeId, lot.product_id)
    return { lots: [{ lot, product, expected: saleableBalance(ctx.db, lotId) }], normalized: { scopeType, productId: lot.product_id, rack: null, lotId } }
  }
  if (scopeType === 'product') {
    const productId = clean(input.productId)
    if (!productId) throw badRequest('VALIDATION_ERROR', 'productId is required for a product-scoped count')
    const product = getProduct(ctx.db, ctx.actor.storeId, productId)
    const lotRows = ctx.db.prepare('SELECT * FROM lots WHERE store_id = ? AND product_id = ? ORDER BY expiry_date ASC, created_at ASC, id ASC').all(ctx.actor.storeId, productId) as unknown as LotRow[]
    const lots = lotRows
      .map((lot) => ({ lot, product, expected: saleableBalance(ctx.db, lot.id) }))
      .filter((l) => l.expected > 0)
    return { lots, normalized: { scopeType, productId, rack: null, lotId: null } }
  }
  const rack = clean(input.rack)
  if (!rack) throw badRequest('VALIDATION_ERROR', 'rack is required for a rack-scoped count')
  const lotRows = ctx.db
    .prepare(
      `SELECT l.* FROM lots l JOIN products p ON p.id = l.product_id AND p.store_id = l.store_id
       WHERE l.store_id = ? AND upper(COALESCE(NULLIF(TRIM(l.rack), ''), NULLIF(TRIM(p.default_rack), ''), 'Unassigned')) = upper(?)
       ORDER BY p.name COLLATE NOCASE ASC, l.expiry_date ASC, l.created_at ASC, l.id ASC`,
    )
    .all(ctx.actor.storeId, rack) as unknown as LotRow[]
  const lots: Array<{ lot: LotRow; product: ProductRow; expected: number }> = []
  for (const lot of lotRows) {
    const expected = saleableBalance(ctx.db, lot.id)
    if (expected > 0) lots.push({ lot, product: getProduct(ctx.db, ctx.actor.storeId, lot.product_id), expected })
  }
  return { lots, normalized: { scopeType, productId: null, rack, lotId: null } }
}

export function createStockCount(ctx: ServiceContext, input: StockCountScopeInput): StockCountView {
  assertPermission(ctx, 'inventory.count.submit')
  return withImmediate(ctx.db, () => {
    const now = ctx.now()
    const { lots, normalized } = countScopeLots(ctx, input)
    if (lots.length === 0) {
      throw conflict('COUNT_EMPTY', 'No saleable stock was found in the selected count scope; choose a different product, rack or lot')
    }
    const id = newId()
    const iso = now.toISOString()
    ctx.db
      .prepare(
        `INSERT INTO stock_counts(id, store_id, status, scope_type, rack, product_id, lot_id, note, created_by, created_at)
         VALUES (?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, ctx.actor.storeId, normalized.scopeType, normalized.rack, normalized.productId, normalized.lotId, clean(input.note), ctx.actor.userId, iso)
    for (const entry of lots) {
      // observed defaults to the expected snapshot (variance 0) and is replaced
      // when the counter records the physical quantity via PATCH lines.
      ctx.db
        .prepare(
          `INSERT INTO stock_count_lines(id, count_id, lot_id, product_id, expected_base, observed_base, variance_base, note)
           VALUES (?, ?, ?, ?, ?, ?, 0, NULL)`,
        )
        .run(newId(), id, entry.lot.id, entry.lot.product_id, entry.expected, entry.expected)
    }
    writeAudit(ctx.db, {
      storeId: ctx.actor.storeId,
      actorUserId: ctx.actor.userId,
      action: 'inventory.count.created',
      entityType: 'stock_count',
      entityId: id,
      after: {
        scope: normalized,
        lines: lots.map((l) => ({ lotId: l.lot.id, productId: l.lot.product_id, batchNo: l.lot.batch_no, expectedBase: l.expected })),
        snapshotAt: iso,
      },
      now,
    })
    return getStockCount(ctx, id)
  })
}

export function getStockCount(ctx: ServiceContext, countId: string): StockCountView {
  assertPermission(ctx, 'inventory.read')
  const row = getStockCountRow(ctx, countId)
  return buildStockCountView(ctx, row)
}

export function listStockCounts(
  ctx: ServiceContext,
  query: { status?: string; productId?: string; rack?: string; limit?: number; offset?: number } = {},
): { items: StockCountView[]; total: number; limit: number; offset: number } {
  assertPermission(ctx, 'inventory.read')
  const { limit, offset } = pagination({ limit: query.limit, offset: query.offset })
  const where: string[] = ['store_id = ?']
  const params: unknown[] = [ctx.actor.storeId]
  if (query.status) {
    if (!['draft', 'submitted', 'approved', 'cancelled'].includes(query.status)) throw badRequest('INVALID_STATUS', 'status must be draft, submitted, approved or cancelled')
    where.push('status = ?')
    params.push(query.status)
  }
  if (query.productId) {
    where.push('product_id = ?')
    params.push(query.productId)
  }
  if (query.rack) {
    where.push('upper(COALESCE(rack, \'\')) = upper(?)')
    params.push(query.rack)
  }
  const whereSql = where.join(' AND ')
  const total = Number((ctx.db.prepare(`SELECT COUNT(*) AS c FROM stock_counts WHERE ${whereSql}`).get(...(params as never[])) as { c: number }).c)
  const rows = ctx.db
    .prepare(`SELECT * FROM stock_counts WHERE ${whereSql} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`)
    .all(...(params as never[]), limit, offset) as unknown as StockCountRow[]
  return { items: rows.map((row) => buildStockCountView(ctx, row)), total, limit, offset }
}

export interface StockCountLineUpdate {
  lineId?: string | null
  lotId?: string | null
  observedBase: number
  note?: string | null
}

export function updateStockCountLines(
  ctx: ServiceContext,
  countId: string,
  entries: StockCountLineUpdate[],
): StockCountView {
  assertPermission(ctx, 'inventory.count.submit')
  return withImmediate(ctx.db, () => {
    const count = getStockCountRow(ctx, countId)
    if (count.status !== 'draft') throw conflict('COUNT_NOT_EDITABLE', `This count is ${count.status}; physical quantities can only be edited while it is a draft`)
    if (!Array.isArray(entries) || entries.length === 0) throw badRequest('VALIDATION_ERROR', 'At least one count line observation is required')
    const lines = ctx.db.prepare('SELECT * FROM stock_count_lines WHERE count_id = ?').all(countId) as unknown as StockCountLineRow[]
    const byLineId = new Map(lines.map((l) => [l.id, l]))
    const byLotId = new Map(lines.map((l) => [l.lot_id, l]))
    const seen = new Set<string>()
    const updates: Array<{ lineId: string; lotId: string; beforeObserved: number; observedBase: number; beforeVariance: number; varianceBase: number; note: string | null }> = []
    for (const entry of entries) {
      const line = entry.lineId ? byLineId.get(entry.lineId) : entry.lotId ? byLotId.get(entry.lotId) : undefined
      if (!line) throw notFound('Stock count line', { lineId: entry.lineId ?? null, lotId: entry.lotId ?? null })
      if (seen.has(line.id)) throw badRequest('DUPLICATE_COUNT_LINE', 'Each count line can be updated only once per request')
      seen.add(line.id)
      if (!Number.isInteger(entry.observedBase) || entry.observedBase < 0 || entry.observedBase > 10_000_000) {
        throw badRequest('INVALID_OBSERVED_QTY', 'Observed quantity must be a non-negative whole number of base units')
      }
      const note = entry.note === undefined ? line.note : clean(entry.note)
      if (note !== null && note.length > 300) throw badRequest('VALIDATION_ERROR', 'Line note must be at most 300 characters')
      const variance = entry.observedBase - line.expected_base
      ctx.db.prepare('UPDATE stock_count_lines SET observed_base = ?, variance_base = ?, note = ? WHERE id = ? AND count_id = ?').run(entry.observedBase, variance, note, line.id, countId)
      updates.push({
        lineId: line.id,
        lotId: line.lot_id,
        beforeObserved: line.observed_base,
        observedBase: entry.observedBase,
        beforeVariance: line.variance_base,
        varianceBase: variance,
        note,
      })
    }
    writeAudit(ctx.db, {
      storeId: ctx.actor.storeId,
      actorUserId: ctx.actor.userId,
      action: 'inventory.count.lines_updated',
      entityType: 'stock_count',
      entityId: countId,
      before: { lines: updates.map((u) => ({ lineId: u.lineId, lotId: u.lotId, observedBase: u.beforeObserved, varianceBase: u.beforeVariance })) },
      after: { lines: updates.map((u) => ({ lineId: u.lineId, lotId: u.lotId, observedBase: u.observedBase, varianceBase: u.varianceBase, note: u.note })) },
      now: ctx.now(),
    })
    return getStockCount(ctx, countId)
  })
}

export function submitStockCount(ctx: ServiceContext, countId: string): StockCountView {
  assertPermission(ctx, 'inventory.count.submit')
  return withImmediate(ctx.db, () => {
    const count = getStockCountRow(ctx, countId)
    if (count.status === 'submitted') return buildStockCountView(ctx, count)
    if (count.status !== 'draft') throw conflict('COUNT_NOT_DRAFT', `Only draft counts can be submitted (this count is ${count.status})`)
    const lineCount = Number((ctx.db.prepare('SELECT COUNT(*) AS c FROM stock_count_lines WHERE count_id = ?').get(countId) as { c: number }).c)
    if (lineCount === 0) throw conflict('COUNT_EMPTY', 'Cannot submit an empty stock count')
    const now = ctx.now()
    ctx.db.prepare("UPDATE stock_counts SET status = 'submitted', submitted_by = ?, submitted_at = ? WHERE id = ? AND store_id = ?").run(ctx.actor.userId, now.toISOString(), countId, ctx.actor.storeId)
    writeAudit(ctx.db, {
      storeId: ctx.actor.storeId,
      actorUserId: ctx.actor.userId,
      action: 'inventory.count.submitted',
      entityType: 'stock_count',
      entityId: countId,
      before: { status: 'draft' },
      after: { status: 'submitted' },
      now,
    })
    return getStockCount(ctx, countId)
  })
}

export interface StockCountApprovalResult extends StockCountView {
  adjustments: Array<{
    lineId: string
    lotId: string
    batchNo: string | null
    productId: string
    beforeQty: number
    afterQty: number
    varianceBase: number
    reason: string
    valuationBeforePaise: number
    valuationAfterPaise: number
    valuationDeltaPaise: number
    movementId: string
  }>
  adjustmentGroupId: string | null
  approval: { approvedBy: string; approvedAt: string; reason: string | null; valuationEffectPaise: number }
}

export function approveStockCount(ctx: ServiceContext, countId: string, input: { reason?: string | null } = {}): StockCountApprovalResult {
  assertPermission(ctx, 'inventory.count.approve')
  return withImmediate(ctx.db, () => {
    const count = getStockCountRow(ctx, countId)
    if (count.status === 'approved') throw conflict('COUNT_ALREADY_APPROVED', 'This stock count has already been approved; duplicate adjustments are not allowed', { countId, approvedAt: count.approved_at })
    if (count.status !== 'submitted') {
      throw conflict('COUNT_NOT_SUBMITTED', `Only submitted counts can be approved (this count is ${count.status})`, { countId, status: count.status })
    }
    const lines = ctx.db.prepare('SELECT * FROM stock_count_lines WHERE count_id = ? ORDER BY lot_id ASC, id ASC').all(countId) as unknown as StockCountLineRow[]
    if (lines.length === 0) throw conflict('COUNT_EMPTY', 'Cannot approve an empty stock count')
    // INV-08: a variance approval adds stock directly to the saleable bucket. A lot under an open
    // cold-storage excursion must not receive saleable stock through a count adjustment; block
    // before the stale check so the caller gets the specific cold-excursion error and no write.
    const coldVarianceLines = lines.filter((line) => line.observed_base !== line.expected_base && lotHasPendingExcursion(ctx.db, line.lot_id))
    if (coldVarianceLines.length > 0) {
      throw conflict('LOT_UNDER_EXCURSION_REVIEW', 'Stock-count variance lines cannot adjust lots that are under an open cold-storage excursion; disposition the review first', {
        countId,
        lots: coldVarianceLines.map((line) => ({ lotId: line.lot_id, excursionIds: pendingExcursionIds(ctx.db, line.lot_id), varianceBase: line.observed_base - line.expected_base })),
      })
    }
    const reason = clean(input.reason)
    const stale: Array<{ lineId: string; lotId: string; batchNo: string | null; expectedBase: number; currentSaleableBase: number }> = []
    for (const line of lines) {
      const current = saleableBalance(ctx.db, line.lot_id)
      if (current !== line.expected_base) {
        const lot = ctx.db.prepare('SELECT batch_no FROM lots WHERE id = ?').get(line.lot_id) as { batch_no: string } | undefined
        stale.push({ lineId: line.id, lotId: line.lot_id, batchNo: lot?.batch_no ?? null, expectedBase: line.expected_base, currentSaleableBase: current })
      }
    }
    if (stale.length > 0) {
      throw conflict('COUNT_STALE', 'Saleable stock changed after this count was taken. Recount the affected lots and create a new count before approving any adjustment.', {
        countId,
        staleLines: stale,
        guidance: 'Create a new stock count for the affected lots/rack/product; no adjustments were posted for this count.',
      })
    }
    const variances = lines.filter((l) => l.observed_base !== l.expected_base)
    if (variances.length > 0 && !reason) {
      throw badRequest('COUNT_REASON_REQUIRED', 'A reason is required to approve a count with a variance', {
        varianceLines: variances.map((l) => ({ lineId: l.id, lotId: l.lot_id, varianceBase: l.observed_base - l.expected_base })),
      })
    }
    const now = ctx.now()
    const bd = businessDate(ctx)
    const groupId = newId()
    const adjustments: StockCountApprovalResult['adjustments'] = []
    let totalValuationDelta = 0
    for (const line of variances) {
      const lot = getLot(ctx.db, ctx.actor.storeId, line.lot_id)
      const product = getProduct(ctx.db, ctx.actor.storeId, line.product_id)
      const variance = line.observed_base - line.expected_base
      const movementReason = reason as string
      const movement = appendStockMovement(ctx.db, {
        storeId: ctx.actor.storeId,
        lotId: line.lot_id,
        productId: line.product_id,
        movementGroupId: groupId,
        type: 'count_adjustment',
        state: 'saleable',
        qtyDelta: variance,
        sourceType: 'stock_count',
        sourceId: countId,
        reason: movementReason,
        actorUserId: ctx.actor.userId,
        businessDate: bd,
        now,
      })
      const valuationBefore = roundHalfUp(lot.landed_cost_micros * line.expected_base, 1_000_000)
      const valuationAfter = roundHalfUp(lot.landed_cost_micros * line.observed_base, 1_000_000)
      totalValuationDelta += valuationAfter - valuationBefore
      adjustments.push({
        lineId: line.id,
        lotId: line.lot_id,
        batchNo: lot.batch_no,
        productId: line.product_id,
        beforeQty: line.expected_base,
        afterQty: line.observed_base,
        varianceBase: variance,
        reason: movementReason,
        valuationBeforePaise: valuationBefore,
        valuationAfterPaise: valuationAfter,
        valuationDeltaPaise: valuationAfter - valuationBefore,
        movementId: movement.id,
      })
      void product
    }
    const approvedAt = now.toISOString()
    ctx.db
      .prepare("UPDATE stock_counts SET status = 'approved', reason = ?, approved_by = ?, approved_at = ?, approved_business_date = ? WHERE id = ? AND store_id = ? AND status = 'submitted'")
      .run(reason, ctx.actor.userId, approvedAt, bd, countId, ctx.actor.storeId)
    const after = getStockCount(ctx, countId)
    if (after.status !== 'approved') throw conflict('COUNT_STALE', 'The count could not be approved; retry after recounting')
    writeAudit(ctx.db, {
      storeId: ctx.actor.storeId,
      actorUserId: ctx.actor.userId,
      action: 'inventory.count.approved',
      entityType: 'stock_count',
      entityId: countId,
      reason,
      before: {
        status: 'submitted',
        lines: lines.map((l) => ({ lineId: l.id, lotId: l.lot_id, productId: l.product_id, expectedBase: l.expected_base, observedBase: l.observed_base, varianceBase: l.variance_base })),
      },
      after: {
        status: 'approved',
        approvedAt,
        adjustmentGroupId: adjustments.length ? groupId : null,
        adjustments,
        valuationEffectPaise: totalValuationDelta,
        previousCountRetained: true,
      },
      now,
    })
    return {
      ...after,
      adjustments,
      adjustmentGroupId: adjustments.length ? groupId : null,
      approval: { approvedBy: ctx.actor.userId, approvedAt, reason, valuationEffectPaise: totalValuationDelta },
    }
  })
}

// ---------------------------------------------------------------------------
// Reservations
// ---------------------------------------------------------------------------

export interface ReservationRow {
  id: string
  store_id: string
  lot_id: string
  product_id: string
  qty_base: number
  status: 'active' | 'released' | 'consumed' | 'expired'
  source_type: string
  source_id: string | null
  expires_at: string | null
  created_by: string | null
  created_at: string
  released_at: string | null
  consumed_at: string | null
  /** Sale that consumed this reservation (NULL unless status = consumed via a sale). */
  consumed_sale_id: string | null
}

export interface ReservationView {
  id: string
  lotId: string
  productId: string
  qtyBase: number
  status: ReservationRow['status']
  sourceType: string
  sourceId: string | null
  expiresAt: string | null
  createdBy: string | null
  createdAt: string
  releasedAt: string | null
  consumedAt: string | null
  consumedSaleId: string | null
  lot?: { batchNo: string; expiryDate: string; rackDisplay: string; mrpPaise: number } | null
  product?: { skuCode: string; name: string; strength: string | null; packLabel: string } | null
}

function mapReservation(row: ReservationRow, lot?: LotRow | null, product?: ProductRow | null): ReservationView {
  return {
    id: row.id,
    lotId: row.lot_id,
    productId: row.product_id,
    qtyBase: row.qty_base,
    status: row.status,
    sourceType: row.source_type,
    sourceId: row.source_id,
    expiresAt: row.expires_at,
    createdBy: row.created_by,
    createdAt: row.created_at,
    releasedAt: row.released_at,
    consumedAt: row.consumed_at,
    consumedSaleId: row.consumed_sale_id ?? null,
    ...(lot
      ? {
          lot: {
            batchNo: lot.batch_no,
            expiryDate: lot.expiry_date,
            rackDisplay: clean(lot.rack) ?? clean(product?.default_rack) ?? 'Unassigned',
            mrpPaise: lot.mrp_paise,
          },
        }
      : {}),
    ...(product ? { product: { skuCode: product.sku_code, name: product.name, strength: product.strength, packLabel: product.pack_label } } : {}),
  }
}

function getReservationRow(ctx: ServiceContext, reservationId: string): ReservationRow {
  const row = ctx.db.prepare('SELECT * FROM reservations WHERE id = ? AND store_id = ?').get(reservationId, ctx.actor.storeId) as ReservationRow | undefined
  if (!row) throw notFound('Reservation')
  return row
}

function getReservationView(ctx: ServiceContext, reservationId: string): ReservationView {
  const row = getReservationRow(ctx, reservationId)
  const lot = ctx.db.prepare('SELECT * FROM lots WHERE id = ?').get(row.lot_id) as LotRow | undefined
  const product = ctx.db.prepare('SELECT * FROM products WHERE id = ?').get(row.product_id) as ProductRow | undefined
  return mapReservation(row, lot ?? null, product ?? null)
}

// ---------------------------------------------------------------------------
// Reservation lifecycle: expiry sweep + sale-time consume-on-sale (CRM-02)
// ---------------------------------------------------------------------------

type CustomerRequestHoldAction = 'customer_request.reservation_expired' | 'customer_request.reservation_released'

/**
 * Recompute a customer request's persisted readiness from its remaining active holds after a
 * hold was expired or manually released. `completed`/`cancelled` requests are never changed.
 * ready/partially_ready -> waiting when nothing is held, -> partially_ready when less than the
 * requested quantity is held, -> ready when the full quantity is held again. Emits one
 * `customer_request.reservation_expired|released` audit row when the state actually changes.
 */
function reconcileCustomerRequestHolds(
  ctx: ServiceContext,
  requestIds: Iterable<string>,
  now: Date,
  action: CustomerRequestHoldAction,
  detailsFor: (requestId: string) => Record<string, unknown> = () => ({}),
): Array<{ id: string; fromStatus: string; toStatus: string; readyQtyBase: number }> {
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const nowStr = now.toISOString()
  const updated: Array<{ id: string; fromStatus: string; toStatus: string; readyQtyBase: number }> = []
  for (const requestId of new Set(requestIds)) {
    const request = db.prepare('SELECT id, status, qty_base, reservation_id FROM customer_requests WHERE id = ? AND store_id = ?').get(requestId, storeId) as
      | { id: string; status: string; qty_base: number; reservation_id: string | null }
      | undefined
    if (!request || request.status === 'completed' || request.status === 'cancelled') continue
    const active = db
      .prepare("SELECT id, qty_base FROM reservations WHERE store_id = ? AND source_type = 'customer_request' AND source_id = ? AND status = 'active' ORDER BY created_at ASC, rowid ASC")
      .all(storeId, requestId) as Array<{ id: string; qty_base: number }>
    const readyQtyBase = active.reduce((sum, r) => sum + Number(r.qty_base), 0)
    const nextStatus = readyQtyBase <= 0 ? 'waiting' : readyQtyBase >= Number(request.qty_base) ? 'ready' : 'partially_ready'
    const nextReservationId = active[0]?.id ?? null
    if (nextStatus === request.status && nextReservationId === request.reservation_id) continue
    db.prepare('UPDATE customer_requests SET status = ?, reservation_id = ?, updated_at = ? WHERE id = ? AND store_id = ?').run(nextStatus, nextReservationId, nowStr, requestId, storeId)
    writeAudit(db, {
      storeId,
      actorUserId: ctx.actor.userId,
      action,
      entityType: 'customer_request',
      entityId: requestId,
      before: { status: request.status, reservationId: request.reservation_id },
      after: { status: nextStatus, reservationId: nextReservationId, readyQtyBase, ...detailsFor(requestId) },
      now,
    })
    updated.push({ id: requestId, fromStatus: request.status, toStatus: nextStatus, readyQtyBase })
  }
  return updated
}

export interface ReservationSweepResult {
  sweptAt: string
  expiredIds: string[]
  expired: ReservationView[]
  releasedQtyBase: number
  customerRequestsUpdated: Array<{ id: string; fromStatus: string; toStatus: string; readyQtyBase: number }>
}

/**
 * Expire stale active reservations and release their hold back to saleable.
 *
 * A reservation is stale when (a) its `expires_at` has elapsed against the
 * injected clock, (b) the lot has passed its expiry date for the store business
 * date, (c) the lot's batch is under an active recall, or (d) the lot has a
 * not-yet-dispositioned row in a pending_review cold-chain excursion. The stock
 * is never consumed: `reserved -> saleable` moves in the append-only ledger for
 * elapsed/lot-expired holds, recalled-batch holds move to `recalled`, and
 * cold-excursion holds move to `quarantined`; the row becomes `expired`
 * (released_at = sweep time, consumed_at stays NULL), and an
 * `inventory.reservation.expired` audit row is written. Precedence: recall >
 * cold-chain excursion > elapsed > lot-expired. Customer-request holds
 * also reconcile the request state (ready/partially_ready -> waiting/ready/
 * partially_ready) and emit `customer_request.reservation_expired` audit rows.
 *
 * Idempotent: only `status = 'active'` rows are considered, so a repeat sweep
 * (or a concurrent one, serialised by BEGIN IMMEDIATE) finds nothing to do and
 * writes no movements or audits. Called on reservation/customer-request/sale
 * reads and commits, and exposed explicitly via POST /api/reservations/expire.
 */
export function expireStaleReservations(
  ctx: ServiceContext,
  options: { now?: Date; reason?: string } = {},
): ReservationSweepResult {
  const db = ctx.db
  const storeId = ctx.actor.storeId
  return withImmediate(db, () => {
    const now = options.now ?? ctx.now()
    const nowStr = now.toISOString()
    const bd = businessDate(ctx)
    const candidates = db
      .prepare(
        `SELECT r.*, l.expiry_date AS lot_expiry, l.batch_no AS lot_batch, l.rack AS lot_rack, p.default_rack AS product_rack,
           EXISTS (SELECT 1 FROM recalls rc WHERE rc.store_id = r.store_id AND rc.product_id = r.product_id AND rc.batch_no = l.batch_no AND rc.status = 'active') AS recall_active,
           EXISTS (SELECT 1 FROM temperature_excursion_lots el JOIN temperature_excursions e ON e.id = el.excursion_id AND e.store_id = el.store_id
                   WHERE el.lot_id = r.lot_id AND el.store_id = r.store_id AND el.disposition = 'pending' AND e.status = 'pending_review') AS cold_excursion_open,
           (SELECT el.excursion_id FROM temperature_excursion_lots el JOIN temperature_excursions e ON e.id = el.excursion_id AND e.store_id = el.store_id
             WHERE el.lot_id = r.lot_id AND el.store_id = r.store_id AND el.disposition = 'pending' AND e.status = 'pending_review' ORDER BY el.rowid ASC LIMIT 1) AS cold_excursion_id
         FROM reservations r
         JOIN lots l ON l.id = r.lot_id
         JOIN products p ON p.id = r.product_id AND p.store_id = r.store_id
         WHERE r.store_id = ? AND r.status = 'active' AND (
           (r.expires_at IS NOT NULL AND r.expires_at <= ?)
           OR l.expiry_date < ?
           OR EXISTS (SELECT 1 FROM recalls rc WHERE rc.store_id = r.store_id AND rc.product_id = r.product_id AND rc.batch_no = l.batch_no AND rc.status = 'active')
         )
         ORDER BY r.created_at ASC, r.rowid ASC`,
      )
      .all(storeId, nowStr, bd) as unknown as Array<ReservationRow & { lot_expiry: string; lot_batch: string; lot_rack: string | null; product_rack: string | null; recall_active: number; cold_excursion_open: number; cold_excursion_id: string | null }>
    const result: ReservationSweepResult = { sweptAt: nowStr, expiredIds: [], expired: [], releasedQtyBase: 0, customerRequestsUpdated: [] }
    if (candidates.length === 0) return result
    const touchedRequests = new Map<string, string[]>()
    for (const row of candidates) {
      const reservedBalance = stockStateBalance(db, row.lot_id, 'reserved')
      const releaseQty = Math.max(0, Math.min(Number(row.qty_base), reservedBalance))
      // Precedence: active recall > open cold excursion > elapsed expiry > lot expiry.
      // A recalled batch's held units stay out of saleable stock as `recalled`; a
      // hold on a lot under an open cold excursion is routed to `quarantined`
      // (never saleable — the lot is under pharmacist review); only elapsed or
      // lot-expired holds on unrestricted lots return to saleable.
      const sweepReason = row.recall_active
        ? 'lot_recalled'
        : row.cold_excursion_open
          ? 'cold_chain_excursion'
          : row.expires_at && row.expires_at <= nowStr
            ? 'expires_at_elapsed'
            : 'lot_expired'
      const targetState: StockState = sweepReason === 'lot_recalled' ? 'recalled' : sweepReason === 'cold_chain_excursion' ? 'quarantined' : 'saleable'
      let movementGroupId: string | null = null
      if (releaseQty > 0) {
        movementGroupId = moveStockState(db, {
          storeId,
          lotId: row.lot_id,
          productId: row.product_id,
          type: 'reservation_expire',
          from: 'reserved',
          to: targetState,
          qtyBase: releaseQty,
          sourceType: 'reservation',
          sourceId: row.id,
          reason: options.reason ?? 'Reservation expired',
          actorUserId: ctx.actor.userId,
          businessDate: bd,
          now,
        })
        result.releasedQtyBase += releaseQty
      }
      db.prepare("UPDATE reservations SET status = 'expired', released_at = ? WHERE id = ? AND store_id = ? AND status = 'active'").run(nowStr, row.id, storeId)
      writeAudit(db, {
        storeId,
        actorUserId: ctx.actor.userId,
        action: 'inventory.reservation.expired',
        entityType: 'reservation',
        entityId: row.id,
        reason: options.reason ?? sweepReason,
        before: { status: 'active', qtyBase: Number(row.qty_base) },
        after: {
          status: 'expired',
          qtyBase: Number(row.qty_base),
          releasedQtyBase: releaseQty,
          unreleasedQtyBase: Number(row.qty_base) - releaseQty,
          movementGroupId,
          expiresAt: row.expires_at,
          sweepReason,
          targetState,
          quarantineExcursionId: sweepReason === 'cold_chain_excursion' ? row.cold_excursion_id ?? null : null,
          sweptAt: nowStr,
          sourceType: row.source_type,
          sourceId: row.source_id,
          lotId: row.lot_id,
          productId: row.product_id,
        },
        now,
      })
      result.expiredIds.push(row.id)
      result.expired.push({
        ...mapReservation({ ...row, status: 'expired', released_at: nowStr }),
        lot: { batchNo: row.lot_batch, expiryDate: row.lot_expiry, rackDisplay: clean(row.lot_rack) ?? clean(row.product_rack) ?? 'Unassigned', mrpPaise: 0 },
      })
      if (row.source_type === 'customer_request' && row.source_id) {
        const list = touchedRequests.get(row.source_id) ?? []
        list.push(row.id)
        touchedRequests.set(row.source_id, list)
      }
    }
    // Reconcile customer request states for requests whose holds just expired.
    result.customerRequestsUpdated = reconcileCustomerRequestHolds(ctx, touchedRequests.keys(), now, 'customer_request.reservation_expired', (requestId) => ({
      expiredReservationIds: touchedRequests.get(requestId) ?? [],
    }))
    return result
  })
}

/**
 * Explicit sweep endpoint (`POST /api/reservations/expire`). Housekeeping is
 * allowed for roles that can move or sell reserved stock: inventory adjusters,
 * quarantine staff and counter sales (cashier). Accountants/read-only roles get
 * 403; reads still sweep lazily because they use `listReservations`/`getReservation`.
 */
export function sweepReservations(ctx: ServiceContext, input: { reason?: string | null } = {}): ReservationSweepResult {
  const allowed = ['inventory.adjust', 'inventory.quarantine', 'sale.create'] as const
  if (!allowed.some((permission) => ctx.actor.permissions.has(permission))) {
    throw forbidden('Missing permission: one of inventory.adjust, inventory.quarantine, sale.create', { permissions: [...allowed] })
  }
  return expireStaleReservations(ctx, { reason: clean(input.reason) ?? undefined })
}

export interface LinkedCustomerRequestInfo {
  id: string
  customerId: string | null
  productId: string
  qtyBase: number
  status: string
}

export interface SaleReservationCandidate {
  reservation: ReservationRow
  lot: LotRow
}

export interface ResolveSaleReservationsInput {
  customerId?: string | null
  customerRequestId?: string | null
  reservationIds?: string[]
  productIds: string[]
  /** Products whose sale item explicitly selected lots; auto-holds must not disturb them. */
  explicitLotProductIds?: string[]
}

/**
 * Resolve which active reservations a sale should consume at commit, in FEFO
 * order. Matching rules (documented contract):
 *  - `customerRequestId`: all active holds for that request (product must be on
 *    the sale; the request's customer must match the sale customer).
 *  - no explicit request + no explicit reservationIds + `customerId`: when the
 *    customer has exactly one ready/partially_ready request for a product on
 *    the sale it is auto-linked; all `source_type='customer', source_id=customerId`
 *    holds for sale products are always auto-consumed for that customer.
 *  - `reservationIds`: explicit selection of active holds; customer-request
 *    reservations require their request to be linked, customer holds require the
 *    matching customer. Manual/other holds may be named explicitly.
 * Expired/recalled lots are never returned as candidates. This function is
 * read-only (apart from the expiry sweep it performs first).
 */
export function resolveSaleReservations(
  ctx: ServiceContext,
  input: ResolveSaleReservationsInput,
): { linkedRequest: LinkedCustomerRequestInfo | null; candidates: SaleReservationCandidate[] } {
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const now = ctx.now()
  const nowStr = now.toISOString()
  const bd = businessDate(ctx)
  expireStaleReservations(ctx, { now })
  const productIds = [...new Set(input.productIds)]
  const productSet = new Set(productIds)
  const explicitLotProducts = new Set(input.explicitLotProductIds ?? [])
  const explicitIds = [...new Set(input.reservationIds ?? [])]
  if (productIds.length === 0) return { linkedRequest: null, candidates: [] }

  const loadRequest = (requestId: string): LinkedCustomerRequestInfo => {
    const request = db.prepare('SELECT id, customer_id, product_id, qty_base, status FROM customer_requests WHERE id = ? AND store_id = ?').get(requestId, storeId) as
      | { id: string; customer_id: string | null; product_id: string; qty_base: number; status: string }
      | undefined
    if (!request) throw notFound('Customer request')
    if (request.status === 'cancelled') throw conflict('REQUEST_CANCELLED', 'This customer request was cancelled and cannot be linked to a sale', { requestId })
    if (request.status === 'completed') throw conflict('REQUEST_ALREADY_COMPLETED', 'This customer request is already completed', { requestId })
    if (!productSet.has(request.product_id)) {
      throw conflict('SALE_PRODUCT_MISMATCH', 'The sale does not contain the product of the linked customer request', { requestId, requestProductId: request.product_id, saleProductIds: productIds })
    }
    if (request.customer_id && request.customer_id !== (input.customerId ?? null)) {
      throw conflict('SALE_CUSTOMER_MISMATCH', 'The sale customer does not match the linked customer request', { requestId, requestCustomerId: request.customer_id, saleCustomerId: input.customerId ?? null })
    }
    return { id: request.id, customerId: request.customer_id, productId: request.product_id, qtyBase: Number(request.qty_base), status: request.status }
  }

  let linkedRequest: LinkedCustomerRequestInfo | null = null
  if (input.customerRequestId) {
    linkedRequest = loadRequest(input.customerRequestId)
  } else if (explicitIds.length === 0 && input.customerId) {
    const rows = db
      .prepare("SELECT id, customer_id, product_id, qty_base, status FROM customer_requests WHERE store_id = ? AND customer_id = ? AND status IN ('ready','partially_ready') ORDER BY created_at ASC, rowid ASC")
      .all(storeId, input.customerId) as Array<{ id: string; customer_id: string | null; product_id: string; qty_base: number; status: string }>
    // Explicit-lot sale items are allocated by the caller's chosen lots; do not auto-link or auto-consume a hold for them.
    const matches = rows.filter((r) => productSet.has(r.product_id) && !explicitLotProducts.has(r.product_id))
    // Exactly one open ready request for this customer + product => unambiguous auto-link.
    if (matches.length === 1) {
      const r = matches[0]
      linkedRequest = { id: r.id, customerId: r.customer_id, productId: r.product_id, qtyBase: Number(r.qty_base), status: r.status }
    }
  }

  const candidates: SaleReservationCandidate[] = []
  const seen = new Set<string>()
  const addReservation = (row: ReservationRow): void => {
    if (seen.has(row.id)) return
    seen.add(row.id)
    const lot = getLot(db, storeId, row.lot_id)
    // Never consume expired or recalled stock, even if a hold survived the sweep.
    if (lot.expiry_date < bd) return
    if (activeRecallForBatch(db, storeId, row.product_id, lot.batch_no)) return
    // INV-08: never consume a hold on a lot under an open temperature excursion.
    // Excursion detection expires such holds and quarantines the reserved units;
    // this backstop covers any hold that exists while the review is still open.
    if (lotHasPendingExcursion(db, row.lot_id)) return
    candidates.push({ reservation: row, lot })
  }

  // Explicit reservations may themselves identify a customer request; bind it so the
  // request state/fulfilment can be reconciled after the sale.
  if (!linkedRequest && explicitIds.length > 0) {
    const requestIds = new Set<string>()
    for (const id of explicitIds) {
      const row = db.prepare('SELECT source_type, source_id FROM reservations WHERE id = ? AND store_id = ?').get(id, storeId) as { source_type: string; source_id: string | null } | undefined
      if (row?.source_type === 'customer_request' && row.source_id) requestIds.add(row.source_id)
    }
    if (requestIds.size > 1) throw conflict('RESERVATION_REQUEST_MISMATCH', 'Reservations from more than one customer request cannot be consumed by a single sale without customerRequestId', { requestIds: [...requestIds] })
    if (requestIds.size === 1) linkedRequest = loadRequest([...requestIds][0])
  }

  if (linkedRequest) {
    const rows = db
      .prepare(
        "SELECT * FROM reservations WHERE store_id = ? AND source_type = 'customer_request' AND source_id = ? AND product_id = ? AND status = 'active' AND (expires_at IS NULL OR expires_at > ?) ORDER BY created_at ASC, rowid ASC",
      )
      .all(storeId, linkedRequest.id, linkedRequest.productId, nowStr) as unknown as ReservationRow[]
    for (const row of rows) addReservation(row)
  }

  for (const id of explicitIds) {
    const row = db.prepare('SELECT * FROM reservations WHERE id = ? AND store_id = ?').get(id, storeId) as ReservationRow | undefined
    if (!row) throw conflict('RESERVATION_NOT_FOUND', `Reservation ${id} was not found in this store`, { reservationId: id })
    if (row.status !== 'active') throw conflict('RESERVATION_NOT_ACTIVE', `Reservation ${id} is ${row.status} and cannot be consumed`, { reservationId: id, status: row.status })
    if (!productSet.has(row.product_id)) throw conflict('RESERVATION_PRODUCT_MISMATCH', 'A reservation for a different product cannot be consumed by this sale', { reservationId: id, productId: row.product_id, saleProductIds: productIds })
    if (row.source_type === 'customer_request' && (!linkedRequest || linkedRequest.id !== row.source_id)) {
      throw conflict('RESERVATION_REQUEST_MISMATCH', 'A customer-request reservation can only be consumed by a sale linked to that request', { reservationId: id, requestId: row.source_id })
    }
    if (row.source_type === 'customer' && row.source_id !== (input.customerId ?? null)) {
      throw conflict('RESERVATION_CUSTOMER_MISMATCH', 'A customer hold can only be consumed by a sale for the same customer', { reservationId: id, reservationCustomerId: row.source_id, saleCustomerId: input.customerId ?? null })
    }
    if (lotHasPendingExcursion(db, row.lot_id)) {
      throw conflict('LOT_UNDER_EXCURSION_REVIEW', 'This reservation is on a lot under an open temperature excursion and cannot be consumed; a pharmacist must resolve the review first', {
        reservationId: id,
        lotId: row.lot_id,
      })
    }
    addReservation(row)
  }

  // Customer-held stock (generic reservations) is auto-consumed for the same customer.
  if (input.customerId && explicitIds.length === 0) {
    const rows = db
      .prepare("SELECT * FROM reservations WHERE store_id = ? AND source_type = 'customer' AND source_id = ? AND status = 'active' AND (expires_at IS NULL OR expires_at > ?) ORDER BY created_at ASC, rowid ASC")
      .all(storeId, input.customerId, nowStr) as unknown as ReservationRow[]
    for (const row of rows) if (productSet.has(row.product_id) && !explicitLotProducts.has(row.product_id)) addReservation(row)
  }

  // Explicit customer-request/reservation holds plus explicit item lots for the same product are
  // ambiguous: the explicit lot allocation would over-subscribe the reserved units. Reject clearly.
  const explicitOverlap = candidates.filter((c) => explicitLotProducts.has(c.reservation.product_id))
  if (explicitOverlap.length > 0) {
    throw conflict('RESERVATION_EXPLICIT_LOT_CONFLICT', 'Explicit lot selection cannot be combined with a linked customer request or reservation for the same product; remove the explicit lots or unlink the reservation', {
      productIds: [...new Set(explicitOverlap.map((c) => c.reservation.product_id))],
      reservationIds: explicitOverlap.map((c) => c.reservation.id),
    })
  }

  candidates.sort(
    (a, b) =>
      a.lot.expiry_date.localeCompare(b.lot.expiry_date) ||
      a.lot.created_at.localeCompare(b.lot.created_at) ||
      a.reservation.created_at.localeCompare(b.reservation.created_at) ||
      a.reservation.id.localeCompare(b.reservation.id),
  )
  return { linkedRequest, candidates }
}

export interface ReservationTake {
  reservationId: string
  qtyBase: number
}

export interface ReservationConsumptionRecord {
  sourceReservationId: string
  consumedReservationId: string
  consumedQtyBase: number
  remainingQtyBase: number
  status: 'consumed' | 'active'
  sourceType: string
  sourceId: string | null
  saleId: string
}

/**
 * Apply the reservation-row side of a sale's consume-on-sale plan. The sale
 * line loop has already written the `reserved` ledger outflows; this marks the
 * matched rows consumed (full) or splits off a consumed row and shrinks the
 * active remainder (partial). Must run inside the sale's BEGIN IMMEDIATE
 * transaction so any failure rolls the whole sale (stock, rows, audit) back.
 * A second apply for the same sale/reservation cannot succeed: the row is no
 * longer active (or no longer has enough qty), returning RESERVATION_NOT_ACTIVE
 * / RESERVATION_CONFLICT.
 */
export function applyReservationConsumption(
  ctx: ServiceContext,
  input: { saleId: string; takes: ReservationTake[]; now?: Date },
): ReservationConsumptionRecord[] {
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const now = input.now ?? ctx.now()
  const nowStr = now.toISOString()
  const records: ReservationConsumptionRecord[] = []
  for (const take of input.takes) {
    if (!Number.isInteger(take.qtyBase) || take.qtyBase <= 0) throw badRequest('INVALID_QUANTITY', 'Reservation consumption quantity must be a positive whole number of base units')
    const row = db.prepare('SELECT * FROM reservations WHERE id = ? AND store_id = ?').get(take.reservationId, storeId) as ReservationRow | undefined
    if (!row) throw conflict('RESERVATION_NOT_FOUND', `Reservation ${take.reservationId} no longer exists`, { reservationId: take.reservationId })
    if (row.status !== 'active') {
      throw conflict('RESERVATION_NOT_ACTIVE', `Reservation ${row.id} is ${row.status} and cannot be consumed`, { reservationId: row.id, status: row.status, saleId: input.saleId })
    }
    if (lotHasPendingExcursion(db, row.lot_id)) {
      throw conflict('LOT_UNDER_EXCURSION_REVIEW', 'This reservation is on a lot under an open temperature excursion and cannot be consumed', {
        reservationId: row.id,
        lotId: row.lot_id,
        saleId: input.saleId,
      })
    }
    const currentQty = Number(row.qty_base)
    if (take.qtyBase > currentQty) {
      throw conflict('RESERVATION_CONFLICT', 'Reservation quantity changed during the sale', { reservationId: row.id, requestedQtyBase: take.qtyBase, availableQtyBase: currentQty, saleId: input.saleId })
    }
    let consumedReservationId = row.id
    let remainingQtyBase: number
    if (take.qtyBase === currentQty) {
      db.prepare("UPDATE reservations SET status = 'consumed', consumed_at = ?, consumed_sale_id = ? WHERE id = ? AND store_id = ? AND status = 'active'").run(nowStr, input.saleId, row.id, storeId)
      remainingQtyBase = 0
    } else {
      remainingQtyBase = currentQty - take.qtyBase
      db.prepare('UPDATE reservations SET qty_base = ? WHERE id = ? AND store_id = ?').run(remainingQtyBase, row.id, storeId)
      consumedReservationId = newId()
      db.prepare(
        `INSERT INTO reservations(id, store_id, lot_id, product_id, qty_base, status, source_type, source_id, expires_at, created_by, created_at, consumed_at, consumed_sale_id)
         VALUES (?, ?, ?, ?, ?, 'consumed', ?, ?, ?, ?, ?, ?, ?)`,
      ).run(consumedReservationId, storeId, row.lot_id, row.product_id, take.qtyBase, row.source_type, row.source_id, row.expires_at, row.created_by, row.created_at, nowStr, input.saleId)
    }
    writeAudit(db, {
      storeId,
      actorUserId: ctx.actor.userId,
      action: 'inventory.reservation.consumed',
      entityType: 'reservation',
      entityId: consumedReservationId,
      before: { status: 'active', qtyBase: currentQty, sourceReservationId: row.id },
      after: {
        status: remainingQtyBase > 0 ? 'active' : 'consumed',
        qtyBase: remainingQtyBase,
        consumedQtyBase: take.qtyBase,
        consumedReservationId,
        sourceReservationId: row.id,
        saleId: input.saleId,
        consumedSaleId: input.saleId,
        consumedAt: nowStr,
        sourceType: row.source_type,
        sourceId: row.source_id,
        lotId: row.lot_id,
        productId: row.product_id,
      },
      now,
    })
    records.push({
      sourceReservationId: row.id,
      consumedReservationId,
      consumedQtyBase: take.qtyBase,
      remainingQtyBase,
      status: remainingQtyBase > 0 ? 'active' : 'consumed',
      sourceType: row.source_type,
      sourceId: row.source_id,
      saleId: input.saleId,
    })
  }
  return records
}

export function createReservation(
  ctx: ServiceContext,
  input: { lotId: string; productId?: string | null; qtyBase: number; sourceType: string; sourceId?: string | null; expiresAt?: string | null },
): { reservation: ReservationView; balances: Record<StockState, number>; movementGroupId: string } {
  assertPermission(ctx, 'inventory.adjust')
  return withImmediate(ctx.db, () => {
    // Sweep stale holds first so expired stock returns to saleable before this new hold is placed.
    expireStaleReservations(ctx)
    const lot = getLot(ctx.db, ctx.actor.storeId, input.lotId)
    const product = getProduct(ctx.db, ctx.actor.storeId, lot.product_id)
    if (input.productId && input.productId !== lot.product_id) {
      throw conflict('LOT_PRODUCT_MISMATCH', 'The selected lot does not belong to the supplied product', { lotId: lot.id, productId: input.productId })
    }
    if (product.status !== 'active') throw conflict('PRODUCT_ARCHIVED', 'Stock for an archived product cannot be reserved')
    if (lotHasPendingExcursion(ctx.db, lot.id)) {
      throw conflict('LOT_UNDER_EXCURSION_REVIEW', 'This lot is under an open temperature excursion; stock is quarantined until a pharmacist resolves the review', { lotId: lot.id })
    }
    const qtyBase = requirePositiveInt(input.qtyBase)
    const sourceType = requireText(input.sourceType, 'sourceType', 40)
    const sourceId = clean(input.sourceId)
    if (sourceId !== null && sourceId.length > 100) throw badRequest('VALIDATION_ERROR', 'sourceId must be at most 100 characters')
    let expiresAt: string | null = null
    if (input.expiresAt !== undefined && input.expiresAt !== null && input.expiresAt !== '') {
      const parsed = new Date(String(input.expiresAt))
      if (Number.isNaN(parsed.getTime())) throw badRequest('VALIDATION_ERROR', 'expiresAt must be an ISO date/time')
      expiresAt = parsed.toISOString()
    }
    const now = ctx.now()
    const bd = businessDate(ctx)
    if (expiresAt !== null && expiresAt <= now.toISOString()) {
      throw badRequest('INVALID_EXPIRY', 'expiresAt must be in the future so the hold is not immediately stale', { expiresAt, now: now.toISOString() })
    }
    const before = lotBalances(ctx.db, lot.id)
    const id = newId()
    ctx.db
      .prepare(
        `INSERT INTO reservations(id, store_id, lot_id, product_id, qty_base, status, source_type, source_id, expires_at, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)`,
      )
      .run(id, ctx.actor.storeId, lot.id, lot.product_id, qtyBase, sourceType, sourceId, expiresAt, ctx.actor.userId, now.toISOString())
    let movementGroupId: string
    try {
      movementGroupId = moveStockState(ctx.db, {
        storeId: ctx.actor.storeId,
        lotId: lot.id,
        productId: lot.product_id,
        type: 'reservation',
        sourceType: 'reservation',
        sourceId: id,
        reason: `Reserved for ${sourceType}${sourceId ? ` ${sourceId}` : ''}`,
        actorUserId: ctx.actor.userId,
        businessDate: bd,
        now,
        qtyBase,
        from: 'saleable',
        to: 'reserved',
      })
    } catch (error) {
      // withImmediate rolls back the reservation insert; error propagates.
      throw error
    }
    const after = lotBalances(ctx.db, lot.id)
    writeAudit(ctx.db, {
      storeId: ctx.actor.storeId,
      actorUserId: ctx.actor.userId,
      action: 'inventory.reservation.created',
      entityType: 'reservation',
      entityId: id,
      after: { lotId: lot.id, productId: lot.product_id, qtyBase, sourceType, sourceId, expiresAt, movementGroupId, balances: after },
      before: { balances: before },
      now,
    })
    return { reservation: getReservationView(ctx, id), balances: after, movementGroupId }
  })
}

export function listReservations(
  ctx: ServiceContext,
  query: { status?: string; lotId?: string; productId?: string; sourceType?: string; sourceId?: string; limit?: number; offset?: number } = {},
): { items: ReservationView[]; total: number; limit: number; offset: number } {
  assertPermission(ctx, 'inventory.read')
  // Sweep on read: stale holds never appear as active and their stock is available again.
  expireStaleReservations(ctx)
  const { limit, offset } = pagination({ limit: query.limit, offset: query.offset })
  const where: string[] = ['r.store_id = ?']
  const params: unknown[] = [ctx.actor.storeId]
  if (query.status) {
    if (!['active', 'released', 'consumed', 'expired'].includes(query.status)) throw badRequest('INVALID_STATUS', 'status must be active, released, consumed or expired')
    where.push('r.status = ?')
    params.push(query.status)
  }
  if (query.lotId) {
    where.push('r.lot_id = ?')
    params.push(query.lotId)
  }
  if (query.productId) {
    where.push('r.product_id = ?')
    params.push(query.productId)
  }
  if (query.sourceType) {
    where.push('r.source_type = ?')
    params.push(query.sourceType)
  }
  if (query.sourceId) {
    where.push('r.source_id = ?')
    params.push(query.sourceId)
  }
  const whereSql = where.join(' AND ')
  const total = Number((ctx.db.prepare(`SELECT COUNT(*) AS c FROM reservations r WHERE ${whereSql}`).get(...(params as never[])) as { c: number }).c)
  const rows = ctx.db
    .prepare(
      `SELECT r.*, l.batch_no AS l_batch, l.expiry_date AS l_expiry, l.mrp_paise AS l_mrp, l.rack AS l_rack, p.default_rack AS p_rack,
              p.sku_code AS p_sku, p.name AS p_name, p.strength AS p_strength, p.pack_label AS p_pack
       FROM reservations r JOIN lots l ON l.id = r.lot_id JOIN products p ON p.id = r.product_id AND p.store_id = r.store_id
       WHERE ${whereSql} ORDER BY r.created_at DESC, r.id DESC LIMIT ? OFFSET ?`,
    )
    .all(...(params as never[]), limit, offset) as unknown as Array<
    ReservationRow & { l_batch: string; l_expiry: string; l_mrp: number; l_rack: string | null; p_rack: string | null; p_sku: string; p_name: string; p_strength: string | null; p_pack: string }
  >
  return {
    items: rows.map((r) => ({
      ...mapReservation(r),
      lot: { batchNo: r.l_batch, expiryDate: r.l_expiry, rackDisplay: clean(r.l_rack) ?? clean(r.p_rack) ?? 'Unassigned', mrpPaise: r.l_mrp },
      product: { skuCode: r.p_sku, name: r.p_name, strength: r.p_strength, packLabel: r.p_pack },
    })),
    total,
    limit,
    offset,
  }
}

export function getReservation(ctx: ServiceContext, reservationId: string): { reservation: ReservationView } {
  assertPermission(ctx, 'inventory.read')
  // Sweep on read so an elapsed hold is reported as expired rather than active.
  expireStaleReservations(ctx)
  return { reservation: getReservationView(ctx, reservationId) }
}

export function releaseReservation(
  ctx: ServiceContext,
  reservationId: string,
  input: { reason?: string | null } = {},
): { reservation: ReservationView; balances: Record<StockState, number>; movementGroupId: string } {
  assertPermission(ctx, 'inventory.adjust')
  return withImmediate(ctx.db, () => {
    // Expire elapsed holds first: they are already auto-released by the sweep and cannot be "released" again.
    expireStaleReservations(ctx)
    const row = getReservationRow(ctx, reservationId)
    if (row.status !== 'active') {
      throw conflict('RESERVATION_NOT_ACTIVE', `Only active reservations can be released (this reservation is ${row.status})`, { reservationId, status: row.status })
    }
    const now = ctx.now()
    const bd = businessDate(ctx)
    const before = lotBalances(ctx.db, row.lot_id)
    const reason = clean(input.reason) ?? 'Reservation released'
    // INV-08 defence-in-depth: a stray hold on a lot under an open cold excursion must
    // never be released back to saleable — route it to quarantined (pharmacist review).
    const coldOpen = lotHasPendingExcursion(ctx.db, row.lot_id)
    const targetState: StockState = coldOpen ? 'quarantined' : 'saleable'
    const movementGroupId = moveStockState(ctx.db, {
      storeId: ctx.actor.storeId,
      lotId: row.lot_id,
      productId: row.product_id,
      type: 'reservation_release',
      sourceType: 'reservation',
      sourceId: row.id,
      reason: coldOpen ? `${reason} (lot under open temperature excursion: routed to quarantine)` : reason,
      actorUserId: ctx.actor.userId,
      businessDate: bd,
      now,
      qtyBase: row.qty_base,
      from: 'reserved',
      to: targetState,
    })
    ctx.db.prepare("UPDATE reservations SET status = 'released', released_at = ? WHERE id = ? AND store_id = ? AND status = 'active'").run(now.toISOString(), reservationId, ctx.actor.storeId)
    // Manually releasing a customer-request hold also reconciles the request's persisted readiness.
    if (row.source_type === 'customer_request' && row.source_id) {
      reconcileCustomerRequestHolds(ctx, [row.source_id], now, 'customer_request.reservation_released', () => ({ releasedReservationId: reservationId }))
    }
    const after = lotBalances(ctx.db, row.lot_id)
    writeAudit(ctx.db, {
      storeId: ctx.actor.storeId,
      actorUserId: ctx.actor.userId,
      action: 'inventory.reservation.released',
      entityType: 'reservation',
      entityId: reservationId,
      reason,
      before: { status: 'active', balances: before },
      after: { status: 'released', balances: after, movementGroupId, targetState, sweepReason: coldOpen ? 'cold_chain_excursion' : 'manual_release' },
      now,
    })
    return { reservation: getReservationView(ctx, reservationId), balances: after, movementGroupId }
  })
}

export interface ColdExcursionHoldQuarantineResult {
  movedQtyBase: number
  reservationIds: string[]
  customerRequestsUpdated: Array<{ id: string; fromStatus: string; toStatus: string; readyQtyBase: number }>
}

/**
 * INV-08 cold-excursion quarantine of RESERVED stock.
 *
 * Every active reservation hold on the affected lot is suspended and its held
 * units move `reserved -> quarantined` in the same unit of work as the
 * excursion's saleable quarantine. The reservation row becomes `expired`
 * (`released_at` = sweep time; `consumed_at`/`consumed_sale_id` stay NULL) with
 * audit `inventory.reservation.expired` and `sweepReason='lot_quarantined'`,
 * and customer-request readiness is reconciled (the request downgrades to
 * waiting/partially_ready until a pharmacist releases stock — the suspended
 * hold is NOT automatically restored). Caller (coldchain.ts) must already hold
 * `inventory.temperature.manage` and be inside the excursion transaction.
 *
 * This closes the reserved-stock bypass: a linked/auto-linked sale cannot
 * consume a hold on an affected lot, a reserved-only lot is still recorded as
 * affected, and a later release/expiry of a stray hold routes to quarantined
 * (never back to saleable) while the excursion is open.
 */
export function quarantineReservedForColdExcursion(
  ctx: ServiceContext,
  input: { lotId: string; excursionId: string; reason: string; now: Date },
): ColdExcursionHoldQuarantineResult {
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const now = input.now
  const nowStr = now.toISOString()
  const bd = businessDate(ctx)
  const lot = getLot(db, storeId, input.lotId)
  const rows = db
    .prepare("SELECT * FROM reservations WHERE store_id = ? AND lot_id = ? AND status = 'active' ORDER BY created_at ASC, rowid ASC")
    .all(storeId, input.lotId) as unknown as ReservationRow[]
  let remaining = stockStateBalance(db, input.lotId, 'reserved')
  let movedQtyBase = 0
  const reservationIds: string[] = []
  const requestIds = new Set<string>()
  for (const row of rows) {
    if (remaining <= 0) break
    const suspendQty = Math.min(Number(row.qty_base), remaining)
    if (suspendQty <= 0) continue
    const before = lotBalances(db, input.lotId)
    const movementGroupId = moveStockState(db, {
      storeId,
      lotId: input.lotId,
      productId: row.product_id,
      type: 'cold_excursion_quarantine',
      sourceType: 'temperature_excursion',
      sourceId: input.excursionId,
      reason: input.reason,
      actorUserId: ctx.actor.userId,
      businessDate: bd,
      now,
      qtyBase: suspendQty,
      from: 'reserved',
      to: 'quarantined',
    })
    db.prepare("UPDATE reservations SET status = 'expired', released_at = ? WHERE id = ? AND store_id = ? AND status = 'active'").run(nowStr, row.id, storeId)
    writeAudit(db, {
      storeId,
      actorUserId: ctx.actor.userId,
      action: 'inventory.reservation.expired',
      entityType: 'reservation',
      entityId: row.id,
      reason: input.reason,
      before: { status: 'active', qtyBase: Number(row.qty_base), balances: before },
      after: {
        status: 'expired',
        qtyBase: Number(row.qty_base),
        suspendedQtyBase: suspendQty,
        releasedQtyBase: 0,
        targetState: 'quarantined',
        sweepReason: 'cold_chain_excursion',
        quarantineExcursionId: input.excursionId,
        movementGroupId,
        expiresAt: row.expires_at,
        sourceType: row.source_type,
        sourceId: row.source_id,
        lotId: input.lotId,
        productId: row.product_id,
      },
      now,
    })
    movedQtyBase += suspendQty
    remaining -= suspendQty
    reservationIds.push(row.id)
    if (row.source_type === 'customer_request' && row.source_id) requestIds.add(row.source_id)
  }
  if (remaining > 0) {
    // Untracked reserved balance (no active row): quarantine it too so no reserved
    // units can survive on an affected lot or be released to saleable later.
    moveStockState(db, {
      storeId,
      lotId: input.lotId,
      productId: lot.product_id,
      type: 'cold_excursion_quarantine',
      sourceType: 'temperature_excursion',
      sourceId: input.excursionId,
      reason: input.reason,
      actorUserId: ctx.actor.userId,
      businessDate: bd,
      now,
      qtyBase: remaining,
      from: 'reserved',
      to: 'quarantined',
    })
    movedQtyBase += remaining
  }
  const customerRequestsUpdated = reconcileCustomerRequestHolds(ctx, requestIds, now, 'customer_request.reservation_expired', (requestId) => ({
    sweepReason: 'lot_quarantined',
    quarantineExcursionId: input.excursionId,
    suspendedReservationIds: [...reservationIds],
    requestId,
  }))
  return { movedQtyBase, reservationIds, customerRequestsUpdated }
}

/** Diagnostic used by tests and reports: sum of every state bucket for a lot. */
export function lotTotalBase(db: Db, lotId: string): number {
  const row = db.prepare('SELECT COALESCE(SUM(qty_delta), 0) AS qty FROM stock_movements WHERE lot_id = ?').get(lotId) as { qty: number }
  return Number(row.qty ?? 0)
}
