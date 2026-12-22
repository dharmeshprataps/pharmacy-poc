/**
 * INV-08 cold-storage locations, temperature log and excursion quarantine.
 *
 * Safety contract (documented in docs/architecture/ARCHITECTURE.md §5):
 *  - A storage location carries approved temperature limits in milli-degrees
 *    Celsius (2000 = 2.0 °C, 8000 = 8.0 °C). Each reading snapshots the limits
 *    in force at recording time, so a later limit edit never rewrites history.
 *  - A reading inside [min,max] only records (no stock change). A reading
 *    outside the range opens a `pending_review` excursion, writes the review
 *    history and quarantines the saleable stock of affected lots through the
 *    existing INV-02 state transitions (`saleable -> quarantined`). Quarantined
 *    stock is never saleable and is excluded from FEFO/billing by the ledger
 *    eligibility gate.
 *  - Affected lots are: lots explicitly assigned to the location via
 *    `lots.storage_location_id`, or (when no explicit assignment exists) lots
 *    whose effective product rule `storage_class` matches the location's
 *    `storage_class`. Explicit assignment to another location wins over the
 *    class fallback; an explicit assignment to this location wins over class.
 *  - Nothing here judges medicine stability. Only an actor holding
 *    `inventory.temperature.review` (owner/pharmacist) can disposition the
 *    excursion-quarantined units: release to saleable, dispose, or mark for a
 *    supplier return (stock stays quarantined for the existing EXP-02 flow).
 *    A correction never auto-releases an excursion; a corrected out-of-range
 *    reading can open a new review. `supplier_return` dispositions never move
 *    stock back to saleable.
 *  - All writes run inside the caller's `BEGIN IMMEDIATE` (route writeRoute or
 *    this service's own withImmediate when called directly) so log + excursion
 *    + quarantine movements + events + audit are atomic. Idempotency: optional
 *    `externalRef` unique per (store, source) makes sensor/import retries
 *    return the existing log; repeated lot dispositions/resolve with the same
 *    inputs return the current state unchanged.
 */
import type { Db } from '../db'
import { newId, withImmediate } from '../db'
import type { ServiceContext } from '../context'
import { assertPermission, businessDate } from '../context'
import { AppError, badRequest, conflict, forbidden, notFound } from '../../shared/errors'
import { isIsoDate } from '../../shared/dates'
import { listPermissions } from '../../shared/permissions'
import { writeAudit } from '../audit'
import { rolesForUserStore } from '../auth'
import {
  getLot,
  getProduct,
  getRuleForDate,
  lotBalances,
  moveStockState,
  stockStateBalance,
  type LotRow,
  type ProductRow,
  type StockState,
} from './inventory-core'
import { expireStaleReservations, quarantineReservedForColdExcursion } from './inventory'
import { getQuarantineHoldSummary, holdDetails } from './quarantine-holds'

const MANAGE_PERMISSION = 'inventory.temperature.manage' as const
const REVIEW_PERMISSION = 'inventory.temperature.review' as const
const READ_PERMISSION = 'inventory.read' as const

/** Allowed input temperature range: -50.000 °C .. 100.000 °C. */
const MIN_ALLOWED_MILLI = -50_000
const MAX_ALLOWED_MILLI = 100_000
/** Observed timestamps may be at most this far in the future (sensor clock skew). */
const FUTURE_TOLERANCE_MS = 5 * 60 * 1000

// ---------------------------------------------------------------------------
// Rows and views
// ---------------------------------------------------------------------------

export interface StorageLocationRow {
  id: string
  store_id: string
  code: string
  name: string
  storage_class: string
  min_temp_milli_c: number
  max_temp_milli_c: number
  rack: string | null
  active: number
  notes: string | null
  created_by: string | null
  created_at: string
  updated_at: string
}

export interface StorageLocationView {
  id: string
  code: string
  name: string
  storageClass: string
  minTempMilliC: number
  maxTempMilliC: number
  rack: string | null
  active: boolean
  notes: string | null
  createdBy: string | null
  createdAt: string
  updatedAt: string
  /** Saleable lots that would be quarantined if this location had an excursion right now. */
  affectedLotCount: number
  affectedQtyBase: number
}

export interface TemperatureLogRow {
  id: string
  store_id: string
  location_id: string
  observed_at: string
  recorded_at: string
  temp_milli_c: number
  min_temp_milli_c: number
  max_temp_milli_c: number
  source: 'manual' | 'sensor_import'
  sensor_id: string
  operator_user_id: string
  notes: string | null
  status: 'recorded' | 'superseded'
  corrects_log_id: string | null
  correction_reason: string | null
  superseded_by_log_id: string | null
  external_ref: string | null
  created_at: string
}

export interface TemperatureLogView {
  id: string
  locationId: string
  locationCode: string
  locationName: string
  locationStorageClass: string
  observedAt: string
  recordedAt: string
  tempMilliC: number
  minTempMilliC: number
  maxTempMilliC: number
  inRange: boolean
  source: 'manual' | 'sensor_import'
  sensorId: string
  operatorUserId: string
  operatorName: string | null
  notes: string | null
  status: 'recorded' | 'superseded'
  correctsLogId: string | null
  correctionReason: string | null
  supersededByLogId: string | null
  externalRef: string | null
  excursionId: string | null
  excursionStatus: 'pending_review' | 'resolved' | null
  createdAt: string
}

export type ExcursionStatus = 'pending_review' | 'resolved'
export type LotDisposition = 'pending' | 'released_saleable' | 'disposed' | 'supplier_return'
export type ResolutionDisposition = 'released_saleable' | 'disposed' | 'supplier_return' | 'mixed' | 'no_affected_lots'

export interface TemperatureExcursionRow {
  id: string
  store_id: string
  location_id: string
  log_id: string
  status: ExcursionStatus
  observed_at: string
  temp_milli_c: number
  min_temp_milli_c: number
  max_temp_milli_c: number
  deviation_milli_c: number
  review_owner_user_id: string | null
  resolution_disposition: ResolutionDisposition | null
  resolution_reason: string | null
  resolved_by: string | null
  resolved_at: string | null
  created_at: string
  updated_at: string
}

export interface TemperatureExcursionLotRow {
  id: string
  excursion_id: string
  store_id: string
  lot_id: string
  product_id: string
  qty_base: number
  saleable_qty_base: number
  reserved_qty_base: number
  quarantine_movement_group_id: string | null
  disposition: LotDisposition
  disposition_reason: string | null
  disposition_by: string | null
  disposition_at: string | null
  created_at: string
}

export interface TemperatureExcursionEventRow {
  id: string
  store_id: string
  excursion_id: string
  type: string
  disposition: string | null
  qty_base: number
  lot_id: string | null
  reason: string | null
  actor_user_id: string | null
  created_at: string
}

export interface TemperatureExcursionLotView {
  id: string
  lotId: string
  productId: string
  productName: string
  skuCode: string
  batchNo: string
  expiryDate: string
  rackDisplay: string
  baseUnitLabel: string
  /** Total quantity quarantined by this excursion (saleable + reserved snapshot at detection). */
  qtyBase: number
  /** Saleable component moved to quarantine at detection. */
  saleableQtyBase: number
  /** Reserved-hold component moved to quarantine at detection (holds expired, request reconciled). */
  reservedQtyBase: number
  disposition: LotDisposition
  dispositionReason: string | null
  dispositionBy: string | null
  dispositionByName: string | null
  dispositionAt: string | null
  quarantineMovementGroupId: string | null
  /** Live ledger balances for the lot at read time (all stock states). */
  balances: Record<StockState, number>
}

export interface TemperatureExcursionEventView {
  id: string
  type: string
  disposition: string | null
  qtyBase: number
  lotId: string | null
  reason: string | null
  actorUserId: string | null
  actorName: string | null
  createdAt: string
}

export interface TemperatureExcursionView {
  id: string
  locationId: string
  locationCode: string
  locationName: string
  storageClass: string
  logId: string
  status: ExcursionStatus
  observedAt: string
  tempMilliC: number
  minTempMilliC: number
  maxTempMilliC: number
  deviationMilliC: number
  reviewOwnerUserId: string | null
  reviewOwnerName: string | null
  resolutionDisposition: ResolutionDisposition | null
  resolutionReason: string | null
  resolvedBy: string | null
  resolvedByName: string | null
  resolvedAt: string | null
  createdAt: string
  updatedAt: string
  affectedLotCount: number
  affectedQtyBase: number
  pendingLotCount: number
  pendingQtyBase: number
  lots: TemperatureExcursionLotView[]
  events?: TemperatureExcursionEventView[]
}

export interface StorageLocationInput {
  code?: string
  name?: string
  storageClass?: string
  minTempMilliC?: number
  maxTempMilliC?: number
  rack?: string | null
  active?: boolean
  notes?: string | null
}

export interface TemperatureLogInput {
  locationId?: string
  locationCode?: string
  observedAt?: string
  tempMilliC?: number
  source?: 'manual' | 'sensor_import'
  sensorId?: string
  notes?: string | null
  externalRef?: string | null
}

export interface TemperatureLogCorrectionInput {
  tempMilliC?: number
  observedAt?: string
  sensorId?: string
  notes?: string | null
  reason?: string
}

// ---------------------------------------------------------------------------
// Small validation / mapping helpers
// ---------------------------------------------------------------------------

function clean(value: unknown): string | null {
  if (value === undefined || value === null) return null
  const trimmed = String(value).trim()
  return trimmed === '' ? null : trimmed
}

function requireText(value: unknown, field: string, max: number): string {
  const s = typeof value === 'string' ? value.trim() : ''
  if (!s) throw badRequest('VALIDATION_ERROR', `${field} is required`)
  if (s.length > max) throw badRequest('VALIDATION_ERROR', `${field} must be at most ${max} characters`)
  return s
}

function optionalText(value: unknown, field: string, max: number): string | null {
  const s = clean(value)
  if (s === null) return null
  if (s.length > max) throw badRequest('VALIDATION_ERROR', `${field} must be at most ${max} characters`)
  return s
}

function validateTempMilli(value: unknown, field = 'tempMilliC'): number {
  if (!Number.isInteger(value) || (value as number) < MIN_ALLOWED_MILLI || (value as number) > MAX_ALLOWED_MILLI) {
    throw badRequest('INVALID_TEMPERATURE', `${field} must be an integer in milli-degrees Celsius between ${MIN_ALLOWED_MILLI} and ${MAX_ALLOWED_MILLI} (e.g. 5200 = 5.2°C)`, {
      field,
      value: value ?? null,
    })
  }
  return value as number
}

function validateRange(minTempMilliC: number, maxTempMilliC: number): void {
  if (minTempMilliC > maxTempMilliC) {
    throw badRequest('INVALID_TEMPERATURE_RANGE', 'Minimum temperature cannot be greater than the maximum temperature', { minTempMilliC, maxTempMilliC })
  }
}

function normalizeLocationCode(value: unknown): string {
  const raw = typeof value === 'string' ? value.trim().toUpperCase() : ''
  if (!raw) throw badRequest('VALIDATION_ERROR', 'Location code is required')
  if (!/^[A-Z0-9][A-Z0-9_-]{1,19}$/.test(raw)) {
    throw badRequest('INVALID_LOCATION_CODE', 'Location code must be 2–20 characters: letters, digits, hyphen or underscore', { code: value ?? null })
  }
  return raw
}

function normalizeStorageClass(value: unknown): string {
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (!raw) throw badRequest('VALIDATION_ERROR', 'Storage class is required')
  if (!/^[a-z0-9][a-z0-9 _-]{0,39}$/.test(raw)) {
    throw badRequest('INVALID_STORAGE_CLASS', 'Storage class must be 1–40 characters: letters, digits, space, underscore or hyphen', { storageClass: value ?? null })
  }
  return raw
}

function formatTemp(milli: number): string {
  const sign = milli < 0 ? '-' : ''
  const abs = Math.abs(milli)
  return `${sign}${Math.floor(abs / 1000)}.${String(abs % 1000).padStart(3, '0').slice(0, 1)}°C`
}

function parseObservedAt(value: unknown, now: Date, field = 'observedAt'): string {
  if (typeof value !== 'string' || !value.trim()) throw badRequest('VALIDATION_ERROR', `${field} is required (ISO date-time)`)
  const parsed = new Date(value)
  if (Number.isNaN(parsed.getTime())) throw badRequest('INVALID_TIMESTAMP', `${field} must be a valid ISO date-time`, { field, value })
  if (parsed.getTime() > now.getTime() + FUTURE_TOLERANCE_MS) {
    throw badRequest('OBSERVED_AT_IN_FUTURE', `${field} cannot be more than 5 minutes in the future`, { field, value, now: now.toISOString() })
  }
  return parsed.toISOString()
}

function parseRangeBound(value: unknown, endOfDay: boolean): string | null {
  const raw = clean(value)
  if (raw === null) return null
  if (isIsoDate(raw)) return endOfDay ? `${raw}T23:59:59.999Z` : `${raw}T00:00:00.000Z`
  const parsed = new Date(raw)
  if (Number.isNaN(parsed.getTime())) throw badRequest('INVALID_TIMESTAMP', 'from/to filters must be an ISO date or date-time')
  return parsed.toISOString()
}

function userDisplayName(db: Db, userId: string | null | undefined): string | null {
  if (!userId) return null
  const row = db.prepare('SELECT display_name FROM users WHERE id = ?').get(userId) as { display_name: string } | undefined
  return row?.display_name ?? null
}

function locationRow(db: Db, storeId: string, id: string): StorageLocationRow {
  const row = db.prepare('SELECT * FROM storage_locations WHERE id = ? AND store_id = ?').get(id, storeId) as StorageLocationRow | undefined
  if (!row) throw notFound('Storage location')
  return row
}

function logRow(db: Db, storeId: string, id: string): TemperatureLogRow {
  const row = db.prepare('SELECT * FROM temperature_logs WHERE id = ? AND store_id = ?').get(id, storeId) as TemperatureLogRow | undefined
  if (!row) throw notFound('Temperature log')
  return row
}

function excursionRow(db: Db, storeId: string, id: string): TemperatureExcursionRow {
  const row = db.prepare('SELECT * FROM temperature_excursions WHERE id = ? AND store_id = ?').get(id, storeId) as TemperatureExcursionRow | undefined
  if (!row) throw notFound('Temperature excursion')
  return row
}

interface AffectedLot {
  lot: LotRow & { storage_location_id?: string | null }
  product: ProductRow
  qtyBase: number
  saleableQtyBase: number
  reservedQtyBase: number
  matchReason: 'assigned' | 'storage_class'
}

/**
 * Lots with saleable OR reserved stock that would be affected by an excursion at
 * `location` right now. Reserved units are covered too: a hold on an affected
 * lot is suspended/quarantined, so it cannot be consumed by a linked sale and
 * no later release/expiry can move it back to saleable. Explicit lot assignment
 * wins over the product-rule storage-class fallback.
 */
function findAffectedLots(db: Db, storeId: string, location: StorageLocationRow, bd: string): AffectedLot[] {
  const lots = db
    .prepare(
      `SELECT l.*,
              COALESCE(SUM(CASE WHEN m.state = 'saleable' THEN m.qty_delta ELSE 0 END), 0) AS saleable_balance,
              COALESCE(SUM(CASE WHEN m.state = 'reserved' THEN m.qty_delta ELSE 0 END), 0) AS reserved_balance
       FROM lots l LEFT JOIN stock_movements m ON m.lot_id = l.id
       WHERE l.store_id = ?
       GROUP BY l.id
       HAVING saleable_balance > 0 OR reserved_balance > 0
       ORDER BY l.expiry_date ASC, l.created_at ASC, l.id ASC`,
    )
    .all(storeId) as unknown as Array<LotRow & { storage_location_id?: string | null; saleable_balance: number; reserved_balance: number }>
  const ruleByProduct = new Map<string, string | null>()
  const affected: AffectedLot[] = []
  for (const lot of lots) {
    const assigned = lot.storage_location_id ?? null
    if (assigned) {
      if (assigned === location.id) {
        const saleableQtyBase = Number(lot.saleable_balance)
        const reservedQtyBase = Number(lot.reserved_balance)
        affected.push({ lot, product: getProduct(db, storeId, lot.product_id), qtyBase: saleableQtyBase + reservedQtyBase, saleableQtyBase, reservedQtyBase, matchReason: 'assigned' })
      }
      continue
    }
    // No explicit location: fall back to the effective product rule's storage class.
    let storageClass = ruleByProduct.get(lot.product_id)
    if (storageClass === undefined) {
      storageClass = getRuleForDate(db, storeId, lot.product_id, bd)?.storage_class?.trim().toLowerCase() ?? null
      ruleByProduct.set(lot.product_id, storageClass)
    }
    if (storageClass && storageClass === location.storage_class) {
      const saleableQtyBase = Number(lot.saleable_balance)
      const reservedQtyBase = Number(lot.reserved_balance)
      affected.push({ lot, product: getProduct(db, storeId, lot.product_id), qtyBase: saleableQtyBase + reservedQtyBase, saleableQtyBase, reservedQtyBase, matchReason: 'storage_class' })
    }
  }
  return affected
}

// ---------------------------------------------------------------------------
// Storage locations
// ---------------------------------------------------------------------------

function buildLocationView(ctx: ServiceContext, row: StorageLocationRow): StorageLocationView {
  const bd = businessDate(ctx)
  const affected = findAffectedLots(ctx.db, ctx.actor.storeId, row, bd)
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    storageClass: row.storage_class,
    minTempMilliC: Number(row.min_temp_milli_c),
    maxTempMilliC: Number(row.max_temp_milli_c),
    rack: row.rack,
    active: row.active === 1,
    notes: row.notes,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    affectedLotCount: affected.length,
    affectedQtyBase: affected.reduce((sum, lot) => sum + lot.qtyBase, 0),
  }
}

export function listStorageLocations(
  ctx: ServiceContext,
  query: { active?: boolean; q?: string; limit?: number; offset?: number } = {},
): { items: StorageLocationView[]; total: number } {
  assertPermission(ctx, READ_PERMISSION)
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const where: string[] = ['store_id = ?']
  const params: unknown[] = [storeId]
  if (query.active !== undefined) {
    where.push('active = ?')
    params.push(query.active ? 1 : 0)
  }
  if (query.q) {
    const like = `%${query.q}%`
    where.push("(code LIKE ? OR name LIKE ? OR storage_class LIKE ? OR COALESCE(rack, '') LIKE ?)")
    params.push(like, like, like, like)
  }
  const whereSql = where.join(' AND ')
  const total = (db.prepare(`SELECT COUNT(*) AS c FROM storage_locations WHERE ${whereSql}`).get(...(params as never[])) as { c: number }).c
  const limit = Math.min(Math.max(query.limit ?? 100, 1), 200)
  const offset = Math.max(query.offset ?? 0, 0)
  const rows = db
    .prepare(`SELECT * FROM storage_locations WHERE ${whereSql} ORDER BY active DESC, code ASC LIMIT ? OFFSET ?`)
    .all(...(params as never[]), limit, offset) as unknown as StorageLocationRow[]
  return { items: rows.map((row) => buildLocationView(ctx, row)), total }
}

export function getStorageLocation(ctx: ServiceContext, id: string): StorageLocationView {
  assertPermission(ctx, READ_PERMISSION)
  return buildLocationView(ctx, locationRow(ctx.db, ctx.actor.storeId, id))
}

export function createStorageLocation(ctx: ServiceContext, input: StorageLocationInput): StorageLocationView {
  assertPermission(ctx, MANAGE_PERMISSION)
  return withImmediate(ctx.db, () => {
    const db = ctx.db
    const storeId = ctx.actor.storeId
    const now = ctx.now()
    const code = normalizeLocationCode(input.code)
    const name = requireText(input.name, 'name', 80)
    const storageClass = normalizeStorageClass(input.storageClass)
    const minTempMilliC = validateTempMilli(input.minTempMilliC, 'minTempMilliC')
    const maxTempMilliC = validateTempMilli(input.maxTempMilliC, 'maxTempMilliC')
    validateRange(minTempMilliC, maxTempMilliC)
    const rack = optionalText(input.rack, 'rack', 40)
    const notes = optionalText(input.notes, 'notes', 1000)
    if (db.prepare('SELECT id FROM storage_locations WHERE store_id = ? AND code = ?').get(storeId, code)) {
      throw conflict('LOCATION_CODE_EXISTS', `A storage location with code ${code} already exists`, { code })
    }
    const id = newId()
    const nowStr = now.toISOString()
    db.prepare(
      `INSERT INTO storage_locations(id, store_id, code, name, storage_class, min_temp_milli_c, max_temp_milli_c, rack, active, notes, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
    ).run(id, storeId, code, name, storageClass, minTempMilliC, maxTempMilliC, rack, notes, ctx.actor.userId, nowStr, nowStr)
    writeAudit(db, {
      storeId,
      actorUserId: ctx.actor.userId,
      action: 'coldchain.location.created',
      entityType: 'storage_location',
      entityId: id,
      after: { code, name, storageClass, minTempMilliC, maxTempMilliC, rack, notes },
      now,
    })
    return buildLocationView(ctx, locationRow(db, storeId, id))
  })
}

export function updateStorageLocation(ctx: ServiceContext, id: string, input: StorageLocationInput): StorageLocationView {
  assertPermission(ctx, MANAGE_PERMISSION)
  return withImmediate(ctx.db, () => {
    const db = ctx.db
    const storeId = ctx.actor.storeId
    const now = ctx.now()
    const before = locationRow(db, storeId, id)
    const name = input.name === undefined ? before.name : requireText(input.name, 'name', 80)
    const storageClass = input.storageClass === undefined ? before.storage_class : normalizeStorageClass(input.storageClass)
    const minTempMilliC = input.minTempMilliC === undefined ? Number(before.min_temp_milli_c) : validateTempMilli(input.minTempMilliC, 'minTempMilliC')
    const maxTempMilliC = input.maxTempMilliC === undefined ? Number(before.max_temp_milli_c) : validateTempMilli(input.maxTempMilliC, 'maxTempMilliC')
    validateRange(minTempMilliC, maxTempMilliC)
    const rack = input.rack === undefined ? before.rack : optionalText(input.rack, 'rack', 40)
    const notes = input.notes === undefined ? before.notes : optionalText(input.notes, 'notes', 1000)
    const active = input.active === undefined ? before.active === 1 : input.active
    db.prepare(
      `UPDATE storage_locations SET name = ?, storage_class = ?, min_temp_milli_c = ?, max_temp_milli_c = ?, rack = ?, active = ?, notes = ?, updated_at = ?
       WHERE id = ? AND store_id = ?`,
    ).run(name, storageClass, minTempMilliC, maxTempMilliC, rack, active ? 1 : 0, notes, now.toISOString(), id, storeId)
    writeAudit(db, {
      storeId,
      actorUserId: ctx.actor.userId,
      action: 'coldchain.location.updated',
      entityType: 'storage_location',
      entityId: id,
      before: {
        name: before.name,
        storageClass: before.storage_class,
        minTempMilliC: Number(before.min_temp_milli_c),
        maxTempMilliC: Number(before.max_temp_milli_c),
        rack: before.rack,
        active: before.active === 1,
        notes: before.notes,
      },
      after: { name, storageClass, minTempMilliC, maxTempMilliC, rack, active, notes },
      now,
    })
    return buildLocationView(ctx, locationRow(db, storeId, id))
  })
}

/**
 * Assign (or clear) the explicit cold-storage location of a lot. Metadata only:
 * no stock movement and no quantity change. Returns the updated lot summary.
 */
export function assignLotStorageLocation(
  ctx: ServiceContext,
  lotId: string,
  input: { storageLocationId: string | null | undefined },
): { lotId: string; storageLocationId: string | null; locationCode: string | null; changed: boolean } {
  assertPermission(ctx, MANAGE_PERMISSION)
  return withImmediate(ctx.db, () => {
    const db = ctx.db
    const storeId = ctx.actor.storeId
    const now = ctx.now()
    const lot = getLot(db, storeId, lotId) as LotRow & { storage_location_id?: string | null }
    const beforeId = lot.storage_location_id ?? null
    let nextId: string | null = null
    let locationCode: string | null = null
    if (input.storageLocationId !== null && input.storageLocationId !== undefined) {
      const loc = locationRow(db, storeId, input.storageLocationId)
      if (loc.active !== 1) throw conflict('LOCATION_INACTIVE', 'Cannot assign a lot to an inactive storage location', { locationId: loc.id })
      nextId = loc.id
      locationCode = loc.code
    }
    if (beforeId === nextId) {
      const current = beforeId ? locationRow(db, storeId, beforeId) : null
      return { lotId: lot.id, storageLocationId: beforeId, locationCode: current?.code ?? locationCode, changed: false }
    }
    db.prepare('UPDATE lots SET storage_location_id = ? WHERE id = ? AND store_id = ?').run(nextId, lot.id, storeId)
    const beforeCode = beforeId ? locationRow(db, storeId, beforeId).code : null
    writeAudit(db, {
      storeId,
      actorUserId: ctx.actor.userId,
      action: 'inventory.lot.storage_location_changed',
      entityType: 'lot',
      entityId: lot.id,
      before: { storageLocationId: beforeId, locationCode: beforeCode },
      after: { storageLocationId: nextId, locationCode },
      now: now,
    })
    return { lotId: lot.id, storageLocationId: nextId, locationCode, changed: true }
  })
}

// ---------------------------------------------------------------------------
// Temperature logs
// ---------------------------------------------------------------------------

function buildLogView(ctx: ServiceContext, row: TemperatureLogRow): TemperatureLogView {
  const db = ctx.db
  const location = db.prepare('SELECT code, name, storage_class FROM storage_locations WHERE id = ? AND store_id = ?').get(row.location_id, row.store_id) as
    | { code: string; name: string; storage_class: string }
    | undefined
  const excursion = db.prepare('SELECT id, status FROM temperature_excursions WHERE log_id = ? AND store_id = ? ORDER BY created_at ASC, rowid ASC LIMIT 1').get(row.id, row.store_id) as
    | { id: string; status: ExcursionStatus }
    | undefined
  return {
    id: row.id,
    locationId: row.location_id,
    locationCode: location?.code ?? '',
    locationName: location?.name ?? '',
    locationStorageClass: location?.storage_class ?? '',
    observedAt: row.observed_at,
    recordedAt: row.recorded_at,
    tempMilliC: Number(row.temp_milli_c),
    minTempMilliC: Number(row.min_temp_milli_c),
    maxTempMilliC: Number(row.max_temp_milli_c),
    inRange: Number(row.temp_milli_c) >= Number(row.min_temp_milli_c) && Number(row.temp_milli_c) <= Number(row.max_temp_milli_c),
    source: row.source,
    sensorId: row.sensor_id,
    operatorUserId: row.operator_user_id,
    operatorName: userDisplayName(db, row.operator_user_id),
    notes: row.notes,
    status: row.status,
    correctsLogId: row.corrects_log_id,
    correctionReason: row.correction_reason,
    supersededByLogId: row.superseded_by_log_id,
    externalRef: row.external_ref,
    excursionId: excursion?.id ?? null,
    excursionStatus: excursion?.status ?? null,
    createdAt: row.created_at,
  }
}

export interface TemperatureLogFilters {
  locationId?: string
  status?: 'recorded' | 'superseded'
  from?: string
  to?: string
  excursionOnly?: boolean
  limit?: number
  offset?: number
}

export function listTemperatureLogs(ctx: ServiceContext, filters: TemperatureLogFilters = {}): { items: TemperatureLogView[]; total: number; limit: number; offset: number } {
  assertPermission(ctx, READ_PERMISSION)
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const where: string[] = ['l.store_id = ?']
  const params: unknown[] = [storeId]
  if (filters.locationId) {
    where.push('l.location_id = ?')
    params.push(filters.locationId)
  }
  if (filters.status) {
    if (!['recorded', 'superseded'].includes(filters.status)) throw badRequest('INVALID_STATUS_FILTER', 'status must be recorded or superseded')
    where.push('l.status = ?')
    params.push(filters.status)
  }
  const from = parseRangeBound(filters.from, false)
  const to = parseRangeBound(filters.to, true)
  if (from) {
    where.push('l.observed_at >= ?')
    params.push(from)
  }
  if (to) {
    where.push('l.observed_at <= ?')
    params.push(to)
  }
  if (filters.excursionOnly) {
    where.push('EXISTS (SELECT 1 FROM temperature_excursions e WHERE e.log_id = l.id AND e.store_id = l.store_id)')
  }
  const whereSql = where.join(' AND ')
  const total = (db.prepare(`SELECT COUNT(*) AS c FROM temperature_logs l WHERE ${whereSql}`).get(...(params as never[])) as { c: number }).c
  const limit = Math.min(Math.max(filters.limit ?? 50, 1), 200)
  const offset = Math.max(filters.offset ?? 0, 0)
  const rows = db
    .prepare(`SELECT l.* FROM temperature_logs l WHERE ${whereSql} ORDER BY l.observed_at DESC, l.created_at DESC, l.rowid DESC LIMIT ? OFFSET ?`)
    .all(...(params as never[]), limit, offset) as unknown as TemperatureLogRow[]
  return { items: rows.map((row) => buildLogView(ctx, row)), total, limit, offset }
}

export function getTemperatureLog(
  ctx: ServiceContext,
  id: string,
): { log: TemperatureLogView; location: StorageLocationView; excursion: TemperatureExcursionView | null; supersedes: TemperatureLogView | null; corrections: TemperatureLogView[] } {
  assertPermission(ctx, READ_PERMISSION)
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const row = logRow(db, storeId, id)
  const excursion = db.prepare('SELECT * FROM temperature_excursions WHERE log_id = ? AND store_id = ? ORDER BY created_at ASC, rowid ASC LIMIT 1').get(row.id, storeId) as
    | TemperatureExcursionRow
    | undefined
  const supersedes = row.corrects_log_id ? buildLogView(ctx, logRow(db, storeId, row.corrects_log_id)) : null
  const corrections = (db.prepare('SELECT * FROM temperature_logs WHERE corrects_log_id = ? AND store_id = ? ORDER BY created_at ASC, rowid ASC').all(row.id, storeId) as unknown as TemperatureLogRow[]).map(
    (r) => buildLogView(ctx, r),
  )
  return {
    log: buildLogView(ctx, row),
    location: buildLocationView(ctx, locationRow(db, storeId, row.location_id)),
    excursion: excursion ? buildExcursionView(ctx, excursion, { includeEvents: true }) : null,
    supersedes,
    corrections,
  }
}

// ---------------------------------------------------------------------------
// Excursions (INV-08 review record)
// ---------------------------------------------------------------------------

function buildExcursionView(ctx: ServiceContext, row: TemperatureExcursionRow, options: { includeEvents?: boolean } = {}): TemperatureExcursionView {
  const db = ctx.db
  const location = db.prepare('SELECT code, name, storage_class FROM storage_locations WHERE id = ? AND store_id = ?').get(row.location_id, row.store_id) as
    | { code: string; name: string; storage_class: string }
    | undefined
  const lotRows = db
    .prepare(
      `SELECT el.*, p.name AS product_name, p.sku_code AS sku_code, p.base_unit_label, p.default_rack,
              l.batch_no AS batch_no, l.expiry_date AS expiry_date, l.rack AS lot_rack
       FROM temperature_excursion_lots el
       JOIN products p ON p.id = el.product_id
       JOIN lots l ON l.id = el.lot_id
       WHERE el.excursion_id = ? AND el.store_id = ?
       ORDER BY l.expiry_date ASC, l.batch_no ASC, el.id ASC`,
    )
    .all(row.id, row.store_id) as unknown as Array<
    TemperatureExcursionLotRow & { product_name: string; sku_code: string; base_unit_label: string; default_rack: string | null; batch_no: string; expiry_date: string; lot_rack: string | null }
  >
  const lots: TemperatureExcursionLotView[] = lotRows.map((lot) => ({
    id: lot.id,
    lotId: lot.lot_id,
    productId: lot.product_id,
    productName: lot.product_name,
    skuCode: lot.sku_code,
    batchNo: lot.batch_no,
    expiryDate: lot.expiry_date,
    rackDisplay: clean(lot.lot_rack) ?? clean(lot.default_rack) ?? 'Unassigned',
    baseUnitLabel: lot.base_unit_label,
    qtyBase: Number(lot.qty_base),
    saleableQtyBase: Number(lot.saleable_qty_base ?? 0),
    reservedQtyBase: Number(lot.reserved_qty_base ?? 0),
    disposition: lot.disposition,
    dispositionReason: lot.disposition_reason,
    dispositionBy: lot.disposition_by,
    dispositionByName: userDisplayName(db, lot.disposition_by),
    dispositionAt: lot.disposition_at,
    quarantineMovementGroupId: lot.quarantine_movement_group_id,
    balances: lotBalances(db, lot.lot_id),
  }))
  const pending = lots.filter((lot) => lot.disposition === 'pending')
  let events: TemperatureExcursionEventView[] | undefined
  if (options.includeEvents) {
    const eventRows = db
      .prepare('SELECT * FROM temperature_excursion_events WHERE excursion_id = ? AND store_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(row.id, row.store_id) as unknown as TemperatureExcursionEventRow[]
    events = eventRows.map((event) => ({
      id: event.id,
      type: event.type,
      disposition: event.disposition,
      qtyBase: Number(event.qty_base),
      lotId: event.lot_id,
      reason: event.reason,
      actorUserId: event.actor_user_id,
      actorName: userDisplayName(db, event.actor_user_id),
      createdAt: event.created_at,
    }))
  }
  return {
    id: row.id,
    locationId: row.location_id,
    locationCode: location?.code ?? '',
    locationName: location?.name ?? '',
    storageClass: location?.storage_class ?? '',
    logId: row.log_id,
    status: row.status,
    observedAt: row.observed_at,
    tempMilliC: Number(row.temp_milli_c),
    minTempMilliC: Number(row.min_temp_milli_c),
    maxTempMilliC: Number(row.max_temp_milli_c),
    deviationMilliC: Number(row.deviation_milli_c),
    reviewOwnerUserId: row.review_owner_user_id,
    reviewOwnerName: userDisplayName(db, row.review_owner_user_id),
    resolutionDisposition: row.resolution_disposition,
    resolutionReason: row.resolution_reason,
    resolvedBy: row.resolved_by,
    resolvedByName: userDisplayName(db, row.resolved_by),
    resolvedAt: row.resolved_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    affectedLotCount: lots.length,
    affectedQtyBase: lots.reduce((sum, lot) => sum + lot.qtyBase, 0),
    pendingLotCount: pending.length,
    pendingQtyBase: pending.reduce((sum, lot) => sum + lot.qtyBase, 0),
    lots,
    ...(events === undefined ? {} : { events }),
  }
}

export interface TemperatureExcursionFilters {
  status?: ExcursionStatus
  locationId?: string
  from?: string
  to?: string
  limit?: number
  offset?: number
}

export function listTemperatureExcursions(
  ctx: ServiceContext,
  filters: TemperatureExcursionFilters = {},
): { items: TemperatureExcursionView[]; total: number; limit: number; offset: number } {
  assertPermission(ctx, READ_PERMISSION)
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const where: string[] = ['store_id = ?']
  const params: unknown[] = [storeId]
  if (filters.status) {
    if (!['pending_review', 'resolved'].includes(filters.status)) throw badRequest('INVALID_STATUS_FILTER', 'status must be pending_review or resolved')
    where.push('status = ?')
    params.push(filters.status)
  }
  if (filters.locationId) {
    where.push('location_id = ?')
    params.push(filters.locationId)
  }
  const from = parseRangeBound(filters.from, false)
  const to = parseRangeBound(filters.to, true)
  if (from) {
    where.push('observed_at >= ?')
    params.push(from)
  }
  if (to) {
    where.push('observed_at <= ?')
    params.push(to)
  }
  const whereSql = where.join(' AND ')
  const total = (db.prepare(`SELECT COUNT(*) AS c FROM temperature_excursions WHERE ${whereSql}`).get(...(params as never[])) as { c: number }).c
  const limit = Math.min(Math.max(filters.limit ?? 50, 1), 200)
  const offset = Math.max(filters.offset ?? 0, 0)
  const rows = db
    .prepare(
      `SELECT * FROM temperature_excursions WHERE ${whereSql}
       ORDER BY CASE status WHEN 'pending_review' THEN 0 ELSE 1 END ASC, created_at DESC, rowid DESC LIMIT ? OFFSET ?`,
    )
    .all(...(params as never[]), limit, offset) as unknown as TemperatureExcursionRow[]
  return { items: rows.map((row) => buildExcursionView(ctx, row, { includeEvents: true })), total, limit, offset }
}

export function getTemperatureExcursion(ctx: ServiceContext, id: string): TemperatureExcursionView {
  assertPermission(ctx, READ_PERMISSION)
  return buildExcursionView(ctx, excursionRow(ctx.db, ctx.actor.storeId, id), { includeEvents: true })
}

export function listTemperatureReviewOwners(ctx: ServiceContext): { items: Array<{ id: string; username: string; displayName: string; roles: string[] }> } {
  assertPermission(ctx, READ_PERMISSION)
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const users = db
    .prepare(
      `SELECT u.id, u.username, u.display_name FROM users u JOIN user_stores us ON us.user_id = u.id
       WHERE us.store_id = ? AND u.active = 1 ORDER BY u.display_name COLLATE NOCASE, u.id`,
    )
    .all(storeId) as Array<{ id: string; username: string; display_name: string }>
  const items = []
  for (const user of users) {
    const roles = rolesForUserStore(db, user.id, storeId)
    if (!listPermissions(roles).includes(REVIEW_PERMISSION)) continue
    items.push({ id: user.id, username: user.username, displayName: user.display_name, roles })
  }
  return { items }
}

// ---------------------------------------------------------------------------
// Detection + quarantine
// ---------------------------------------------------------------------------

interface ExcursionCreateOptions {
  /** Extra reason note recorded on the `detected` event (e.g. correction context). */
  note?: string | null
}

function insertExcursionEvent(
  db: Db,
  input: { storeId: string; excursionId: string; type: string; disposition?: string | null; qtyBase?: number; lotId?: string | null; reason?: string | null; actorUserId: string; now: Date },
): void {
  db.prepare(
    `INSERT INTO temperature_excursion_events(id, store_id, excursion_id, type, disposition, qty_base, lot_id, reason, actor_user_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    newId(),
    input.storeId,
    input.excursionId,
    input.type,
    input.disposition ?? null,
    input.qtyBase ?? 0,
    input.lotId ?? null,
    input.reason ?? null,
    input.actorUserId,
    input.now.toISOString(),
  )
}

/**
 * Open a review record for an out-of-range log and quarantine every affected lot:
 * saleable -> quarantined via inventory-core, and reserved -> quarantined with
 * active holds suspended (expired, request reconciled) via
 * `quarantineReservedForColdExcursion`. Stale/recalled holds are swept first under
 * the existing rules (a hold on a recalled batch goes to `recalled`, never into
 * cold-excursion quarantine). Caller must already hold
 * `inventory.temperature.manage` and be inside the transaction.
 */
function createExcursionForLog(ctx: ServiceContext, log: TemperatureLogRow, location: StorageLocationRow, now: Date, options: ExcursionCreateOptions = {}): string {
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const bd = businessDate(ctx)
  const nowStr = now.toISOString()
  const temp = Number(log.temp_milli_c)
  const min = Number(log.min_temp_milli_c)
  const max = Number(log.max_temp_milli_c)
  const deviation = temp < min ? min - temp : temp > max ? temp - max : 0
  const excursionId = newId()
  db.prepare(
    `INSERT INTO temperature_excursions(id, store_id, location_id, log_id, status, observed_at, temp_milli_c, min_temp_milli_c, max_temp_milli_c,
       deviation_milli_c, review_owner_user_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'pending_review', ?, ?, ?, ?, ?, NULL, ?, ?)`,
  ).run(excursionId, storeId, location.id, log.id, log.observed_at, temp, min, max, deviation, nowStr, nowStr)

  // Sweep stale holds first so elapsed/lot-expired/recalled holds resolve under the existing
  // rules (recall takes precedence: a recalled batch hold moves to `recalled`, not cold quarantine).
  expireStaleReservations(ctx, { now })
  const affected = findAffectedLots(db, storeId, location, bd)
  const readReason = `Out-of-range reading ${formatTemp(temp)} at ${location.code} (${location.name}); approved ${formatTemp(min)}–${formatTemp(max)}`
  insertExcursionEvent(db, {
    storeId,
    excursionId,
    type: 'detected',
    reason: options.note ? `${readReason}. ${options.note}` : readReason,
    actorUserId: ctx.actor.userId,
    now,
  })
  const quarantineReason = `Cold-storage excursion at ${location.code}: ${formatTemp(temp)} outside approved ${formatTemp(min)}–${formatTemp(max)} (log ${log.id})`
  for (const affectedLot of affected) {
    const before = lotBalances(db, affectedLot.lot.id)
    let movementGroupId: string | null = null
    if (affectedLot.saleableQtyBase > 0) {
      movementGroupId = moveStockState(db, {
        storeId,
        lotId: affectedLot.lot.id,
        productId: affectedLot.lot.product_id,
        type: 'cold_excursion_quarantine',
        from: 'saleable',
        to: 'quarantined',
        qtyBase: affectedLot.saleableQtyBase,
        sourceType: 'temperature_excursion',
        sourceId: excursionId,
        reason: quarantineReason,
        actorUserId: ctx.actor.userId,
        businessDate: bd,
        now,
      })
    }
    // Reserved units are affected stock too: suspend every active hold on the lot and move
    // held units reserved -> quarantined. Expired holds never auto-restore.
    let reservedQtyBase = 0
    let reservationIds: string[] = []
    let customerRequestsUpdated: Array<{ id: string; fromStatus: string; toStatus: string; readyQtyBase: number }> = []
    if (affectedLot.reservedQtyBase > 0) {
      const held = quarantineReservedForColdExcursion(ctx, {
        lotId: affectedLot.lot.id,
        excursionId,
        reason: quarantineReason,
        now,
      })
      reservedQtyBase = held.movedQtyBase
      reservationIds = held.reservationIds
      customerRequestsUpdated = held.customerRequestsUpdated
    }
    const quarantinedQtyBase = affectedLot.saleableQtyBase + reservedQtyBase
    const after = lotBalances(db, affectedLot.lot.id)
    db.prepare(
      `INSERT INTO temperature_excursion_lots(id, excursion_id, store_id, lot_id, product_id, qty_base, saleable_qty_base, reserved_qty_base, quarantine_movement_group_id, disposition, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
    ).run(
      newId(),
      excursionId,
      storeId,
      affectedLot.lot.id,
      affectedLot.lot.product_id,
      quarantinedQtyBase,
      affectedLot.saleableQtyBase,
      reservedQtyBase,
      movementGroupId,
      nowStr,
    )
    insertExcursionEvent(db, {
      storeId,
      excursionId,
      type: 'lot_quarantined',
      qtyBase: quarantinedQtyBase,
      lotId: affectedLot.lot.id,
      reason: `Quarantined ${quarantinedQtyBase} base unit(s) (${affectedLot.saleableQtyBase} saleable, ${reservedQtyBase} reserved) from ${affectedLot.matchReason === 'assigned' ? 'explicitly assigned lot' : `storage class "${location.storage_class}"`}${reservationIds.length > 0 ? `; ${reservationIds.length} hold(s) suspended` : ''}`,
      actorUserId: ctx.actor.userId,
      now,
    })
    if (reservationIds.length > 0) {
      insertExcursionEvent(db, {
        storeId,
        excursionId,
        type: 'reservation_quarantined',
        qtyBase: reservedQtyBase,
        lotId: affectedLot.lot.id,
        reason: `Moved ${reservedQtyBase} reserved base unit(s) to quarantine and expired ${reservationIds.length} active hold(s) (reservation ${reservationIds.join(', ')}); customer-request readiness reconciled`,
        actorUserId: ctx.actor.userId,
        now,
      })
    }
    writeAudit(db, {
      storeId,
      actorUserId: ctx.actor.userId,
      action: 'inventory.lot.cold_quarantined',
      entityType: 'lot',
      entityId: affectedLot.lot.id,
      reason: `Cold-storage excursion at ${location.code}`,
      before,
      after: {
        balances: after,
        qtyBase: quarantinedQtyBase,
        saleableQtyBase: affectedLot.saleableQtyBase,
        reservedQtyBase,
        reservationIds,
        customerRequestsUpdated,
        excursionId,
        temperatureLogId: log.id,
        movementGroupId,
        matchReason: affectedLot.matchReason,
      },
      now,
    })
  }
  writeAudit(db, {
    storeId,
    actorUserId: ctx.actor.userId,
    action: 'coldchain.excursion.detected',
    entityType: 'temperature_excursion',
    entityId: excursionId,
    after: {
      status: 'pending_review',
      locationId: location.id,
      locationCode: location.code,
      logId: log.id,
      observedAt: log.observed_at,
      tempMilliC: temp,
      minTempMilliC: min,
      maxTempMilliC: max,
      deviationMilliC: deviation,
      affectedLotCount: affected.length,
      affectedQtyBase: affected.reduce((sum, lot) => sum + lot.qtyBase, 0),
    },
    now,
  })
  return excursionId
}

// ---------------------------------------------------------------------------
// Recording, import and correction
// ---------------------------------------------------------------------------

interface PreparedReading {
  location: StorageLocationRow
  observedAt: string
  tempMilliC: number
  source: 'manual' | 'sensor_import'
  sensorId: string
  notes: string | null
  externalRef: string | null
}

function prepareReading(db: Db, storeId: string, raw: TemperatureLogInput, now: Date, sourceDefault: 'manual' | 'sensor_import', requireActiveLocation: boolean): PreparedReading {
  const locationId = clean(raw.locationId)
  const locationCode = clean(raw.locationCode)
  let location: StorageLocationRow | undefined
  if (locationId) {
    const row = db.prepare('SELECT * FROM storage_locations WHERE id = ? AND store_id = ?').get(locationId, storeId) as StorageLocationRow | undefined
    if (!row) throw notFound('Storage location')
    location = row
  } else if (locationCode) {
    const row = db.prepare('SELECT * FROM storage_locations WHERE store_id = ? AND code = ?').get(storeId, locationCode.toUpperCase()) as StorageLocationRow | undefined
    if (!row) throw notFound('Storage location')
    location = row
  } else {
    throw badRequest('LOCATION_REQUIRED', 'A storage location (locationId or locationCode) is required for every temperature reading')
  }
  if (requireActiveLocation && location.active !== 1) {
    throw conflict('LOCATION_INACTIVE', `Storage location ${location.code} is inactive; reactivate it before recording new readings`, { locationId: location.id, code: location.code })
  }
  const observedAt = parseObservedAt(raw.observedAt, now)
  const tempMilliC = validateTempMilli(raw.tempMilliC, 'tempMilliC')
  const source = raw.source ?? sourceDefault
  if (!['manual', 'sensor_import'].includes(source)) throw badRequest('INVALID_SOURCE', 'source must be manual or sensor_import')
  const sensorId = requireText(raw.sensorId, 'sensorId', 80)
  const notes = optionalText(raw.notes, 'notes', 1000)
  const externalRef = optionalText(raw.externalRef, 'externalRef', 120)
  return { location, observedAt, tempMilliC, source, sensorId, notes, externalRef }
}

interface RecordOutcome {
  row: TemperatureLogRow
  excursionId: string | null
  duplicate: boolean
}

/** Core record path; caller must be inside the transaction and have validated the reading. */
function recordPreparedReading(
  ctx: ServiceContext,
  prepared: PreparedReading,
  now: Date,
  options: { correctsLogId?: string | null; correctionReason?: string | null; nowIso?: string } = {},
): RecordOutcome {
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const location = prepared.location
  const observedAt = prepared.observedAt
  if (prepared.externalRef) {
    const existing = db
      .prepare('SELECT * FROM temperature_logs WHERE store_id = ? AND source = ? AND external_ref = ?')
      .get(storeId, prepared.source, prepared.externalRef) as TemperatureLogRow | undefined
    if (existing) {
      const same =
        existing.location_id === location.id &&
        existing.sensor_id === prepared.sensorId &&
        Number(existing.temp_milli_c) === prepared.tempMilliC &&
        existing.observed_at === observedAt &&
        (existing.corrects_log_id ?? null) === (options.correctsLogId ?? null)
      if (!same) {
        throw conflict('DUPLICATE_EXTERNAL_REF', `externalRef "${prepared.externalRef}" was already used with a different reading`, {
          externalRef: prepared.externalRef,
          existingLogId: existing.id,
        })
      }
      const excursion = db.prepare('SELECT id FROM temperature_excursions WHERE log_id = ? AND store_id = ? ORDER BY created_at ASC LIMIT 1').get(existing.id, storeId) as { id: string } | undefined
      return { row: existing, excursionId: excursion?.id ?? null, duplicate: true }
    }
  }
  const id = newId()
  const nowStr = now.toISOString()
  const min = Number(location.min_temp_milli_c)
  const max = Number(location.max_temp_milli_c)
  db.prepare(
    `INSERT INTO temperature_logs(id, store_id, location_id, observed_at, recorded_at, temp_milli_c, min_temp_milli_c, max_temp_milli_c,
       source, sensor_id, operator_user_id, notes, status, corrects_log_id, correction_reason, external_ref, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'recorded', ?, ?, ?, ?)`,
  ).run(
    id,
    storeId,
    location.id,
    observedAt,
    options.nowIso ?? nowStr,
    prepared.tempMilliC,
    min,
    max,
    prepared.source,
    prepared.sensorId,
    ctx.actor.userId,
    prepared.notes,
    options.correctsLogId ?? null,
    options.correctionReason ?? null,
    options.correctsLogId ? null : prepared.externalRef,
    nowStr,
  )
  const row = logRow(db, storeId, id)
  const inRange = prepared.tempMilliC >= min && prepared.tempMilliC <= max
  writeAudit(db, {
    storeId,
    actorUserId: ctx.actor.userId,
    action: 'coldchain.temperature_log.recorded',
    entityType: 'temperature_log',
    entityId: id,
    after: {
      locationId: location.id,
      locationCode: location.code,
      observedAt,
      tempMilliC: prepared.tempMilliC,
      minTempMilliC: min,
      maxTempMilliC: max,
      inRange,
      source: prepared.source,
      sensorId: prepared.sensorId,
      externalRef: options.correctsLogId ? null : prepared.externalRef,
      correctsLogId: options.correctsLogId ?? null,
    },
    now,
  })
  let excursionId: string | null = null
  if (!inRange) {
    excursionId = createExcursionForLog(ctx, row, location, now, {
      note: options.correctsLogId ? `Corrected reading (log ${options.correctsLogId}): ${options.correctionReason ?? 'correction'}` : null,
    })
  }
  return { row, excursionId, duplicate: false }
}

export interface RecordTemperatureResult {
  log: TemperatureLogView
  excursion: TemperatureExcursionView | null
  duplicate: boolean
}

export function recordTemperatureLog(ctx: ServiceContext, input: TemperatureLogInput): RecordTemperatureResult {
  assertPermission(ctx, MANAGE_PERMISSION)
  return withImmediate(ctx.db, () => {
    const db = ctx.db
    const now = ctx.now()
    const prepared = prepareReading(db, ctx.actor.storeId, input, now, input.source ?? 'manual', true)
    const outcome = recordPreparedReading(ctx, prepared, now)
    return {
      log: buildLogView(ctx, outcome.row),
      excursion: outcome.excursionId ? buildExcursionView(ctx, excursionRow(db, ctx.actor.storeId, outcome.excursionId), { includeEvents: true }) : null,
      duplicate: outcome.duplicate,
    }
  })
}

export interface ImportTemperatureResult {
  received: number
  created: number
  duplicates: number
  logs: TemperatureLogView[]
  excursions: TemperatureExcursionView[]
}

/**
 * Bulk sensor/data-logger import. Every reading needs a location (id or code)
 * and sensorId; all readings are validated and applied in ONE transaction, so
 * a missing sensor/location or malformed row rejects the batch without partial
 * writes. `externalRef` makes a re-import idempotent; an identical retry is
 * counted as a duplicate and creates no new excursion or quarantine.
 */
export function importTemperatureLogs(ctx: ServiceContext, input: { readings?: TemperatureLogInput[] }): ImportTemperatureResult {
  assertPermission(ctx, MANAGE_PERMISSION)
  return withImmediate(ctx.db, () => {
    const db = ctx.db
    const storeId = ctx.actor.storeId
    const now = ctx.now()
    const readings = input.readings
    if (!Array.isArray(readings) || readings.length === 0) throw badRequest('VALIDATION_ERROR', 'readings must contain at least one temperature reading')
    if (readings.length > 500) throw badRequest('VALIDATION_ERROR', 'readings may contain at most 500 entries per import')
    const logs: TemperatureLogView[] = []
    const excursionIds = new Set<string>()
    let created = 0
    let duplicates = 0
    for (let index = 0; index < readings.length; index++) {
      let outcome: RecordOutcome
      try {
        const prepared = prepareReading(db, storeId, readings[index] ?? {}, now, 'sensor_import', true)
        outcome = recordPreparedReading(ctx, prepared, now)
      } catch (error) {
        if (error instanceof AppError) {
          const details = error.details && typeof error.details === 'object' ? (error.details as Record<string, unknown>) : {}
          throw new AppError(error.status, error.code, `Reading ${index + 1}: ${error.message}`, { ...details, index })
        }
        throw error
      }
      if (outcome.duplicate) duplicates += 1
      else created += 1
      if (outcome.excursionId) excursionIds.add(outcome.excursionId)
      logs.push(buildLogView(ctx, outcome.row))
    }
    return {
      received: readings.length,
      created,
      duplicates,
      logs,
      excursions: [...excursionIds].map((id) => buildExcursionView(ctx, excursionRow(db, storeId, id), { includeEvents: true })),
    }
  })
}

export interface CorrectTemperatureResult extends RecordTemperatureResult {
  supersedes: string
}

/**
 * Correct a recorded reading without deleting the original: both rows persist,
 * the original becomes `superseded` and points at the correction. The corrected
 * reading is evaluated against the location limits in force now. An existing
 * excursion is never auto-released by a correction; a corrective out-of-range
 * reading opens a new review record. Correcting the same log twice is rejected.
 */
export function correctTemperatureLog(ctx: ServiceContext, logId: string, input: TemperatureLogCorrectionInput): CorrectTemperatureResult {
  assertPermission(ctx, MANAGE_PERMISSION)
  return withImmediate(ctx.db, () => {
    const db = ctx.db
    const storeId = ctx.actor.storeId
    const now = ctx.now()
    const original = logRow(db, storeId, logId)
    if (original.status === 'superseded') {
      throw conflict('LOG_ALREADY_CORRECTED', 'This temperature log has already been superseded by a correction', {
        logId: original.id,
        supersededByLogId: original.superseded_by_log_id,
      })
    }
    const reason = requireText(input.reason, 'reason', 500)
    const tempMilliC = validateTempMilli(input.tempMilliC, 'tempMilliC')
    const observedAt = input.observedAt === undefined ? original.observed_at : parseObservedAt(input.observedAt, now)
    const sensorId = input.sensorId === undefined ? original.sensor_id : requireText(input.sensorId, 'sensorId', 80)
    const notes = input.notes === undefined ? original.notes : optionalText(input.notes, 'notes', 1000)
    const location = locationRow(db, storeId, original.location_id)
    const prepared: PreparedReading = {
      location,
      observedAt,
      tempMilliC,
      source: original.source,
      sensorId,
      notes,
      externalRef: null,
    }
    // Insert the correction first (so the original's superseded link is consistent in one tx).
    const outcome = recordPreparedReading(ctx, prepared, now, { correctsLogId: original.id, correctionReason: reason, nowIso: original.recorded_at })
    const newLog = outcome.row
    db.prepare("UPDATE temperature_logs SET status = 'superseded', superseded_by_log_id = ?, correction_reason = ? WHERE id = ? AND store_id = ? AND status = 'recorded'").run(
      newLog.id,
      reason,
      original.id,
      storeId,
    )
    writeAudit(db, {
      storeId,
      actorUserId: ctx.actor.userId,
      action: 'coldchain.temperature_log.corrected',
      entityType: 'temperature_log',
      entityId: original.id,
      reason,
      before: {
        status: 'recorded',
        tempMilliC: Number(original.temp_milli_c),
        observedAt: original.observed_at,
        sensorId: original.sensor_id,
        notes: original.notes,
      },
      after: {
        status: 'superseded',
        supersededByLogId: newLog.id,
        tempMilliC,
        observedAt,
        sensorId,
        notes,
        correctionReason: reason,
        newLogInRange: Number(newLog.temp_milli_c) >= Number(newLog.min_temp_milli_c) && Number(newLog.temp_milli_c) <= Number(newLog.max_temp_milli_c),
        newExcursionId: outcome.excursionId,
      },
      now,
    })
    // Retain the correction in the history of any excursion created from the original reading.
    // It is NOT auto-resolved: only a pharmacist review may release quarantined stock.
    const originalExcursion = db.prepare('SELECT * FROM temperature_excursions WHERE log_id = ? AND store_id = ? ORDER BY created_at ASC LIMIT 1').get(original.id, storeId) as
      | TemperatureExcursionRow
      | undefined
    if (originalExcursion) {
      insertExcursionEvent(db, {
        storeId,
        excursionId: originalExcursion.id,
        type: 'log_corrected',
        reason: `Original reading ${formatTemp(Number(original.temp_milli_c))} corrected to ${formatTemp(tempMilliC)} (log ${newLog.id}): ${reason}`,
        actorUserId: ctx.actor.userId,
        now,
      })
      db.prepare('UPDATE temperature_excursions SET updated_at = ? WHERE id = ? AND store_id = ?').run(now.toISOString(), originalExcursion.id, storeId)
    }
    return {
      log: buildLogView(ctx, newLog),
      supersedes: original.id,
      excursion: outcome.excursionId ? buildExcursionView(ctx, excursionRow(db, storeId, outcome.excursionId), { includeEvents: true }) : null,
      duplicate: false,
    }
  })
}

// ---------------------------------------------------------------------------
// Excursion review: owner assignment, lot disposition, resolution
// ---------------------------------------------------------------------------

function validateReviewOwner(db: Db, storeId: string, userId: string): { id: string; displayName: string } {
  const user = db.prepare('SELECT id, display_name, active FROM users WHERE id = ?').get(userId) as { id: string; display_name: string; active: number } | undefined
  if (!user || user.active !== 1) throw badRequest('INVALID_OWNER', 'Action owner must be an active user', { ownerUserId: userId })
  const inStore = db.prepare('SELECT 1 AS ok FROM user_stores WHERE user_id = ? AND store_id = ?').get(userId, storeId)
  if (!inStore) throw badRequest('INVALID_OWNER', 'Action owner must belong to this store', { ownerUserId: userId })
  const roles = rolesForUserStore(db, userId, storeId)
  if (!listPermissions(roles).includes(REVIEW_PERMISSION)) {
    throw badRequest('INVALID_OWNER', 'Action owner must hold inventory.temperature.review (owner or pharmacist)', { ownerUserId: userId })
  }
  return { id: user.id, displayName: user.display_name }
}

export function updateTemperatureExcursion(
  ctx: ServiceContext,
  id: string,
  input: { ownerUserId?: string | null; note?: string | null },
): TemperatureExcursionView & { duplicate?: boolean } {
  assertPermission(ctx, REVIEW_PERMISSION)
  return withImmediate(ctx.db, () => {
    const db = ctx.db
    const storeId = ctx.actor.storeId
    const now = ctx.now()
    const row = excursionRow(db, storeId, id)
    const note = input.note === undefined ? undefined : optionalText(input.note, 'note', 1000)
    if (note !== undefined && note === null) throw badRequest('VALIDATION_ERROR', 'note cannot be blank when supplied')
    if (input.ownerUserId === undefined && note === undefined) {
      return buildExcursionView(ctx, row, { includeEvents: true })
    }
    let changed = false
    if (input.ownerUserId !== undefined) {
      if (row.status === 'resolved') throw conflict('EXCURSION_ALREADY_RESOLVED', 'The action owner cannot be changed after the excursion is resolved', { excursionId: row.id })
      const nextOwner = input.ownerUserId === null ? null : validateReviewOwner(db, storeId, input.ownerUserId).id
      if (nextOwner !== row.review_owner_user_id) {
        db.prepare('UPDATE temperature_excursions SET review_owner_user_id = ?, updated_at = ? WHERE id = ? AND store_id = ?').run(nextOwner, now.toISOString(), row.id, storeId)
        insertExcursionEvent(db, {
          storeId,
          excursionId: row.id,
          type: 'assigned',
          reason: nextOwner ? `Action owner set to ${userDisplayName(db, nextOwner) ?? nextOwner}` : 'Action owner cleared',
          actorUserId: ctx.actor.userId,
          now,
        })
        writeAudit(db, {
          storeId,
          actorUserId: ctx.actor.userId,
          action: 'coldchain.excursion.assigned',
          entityType: 'temperature_excursion',
          entityId: row.id,
          before: { reviewOwnerUserId: row.review_owner_user_id },
          after: { reviewOwnerUserId: nextOwner },
          now,
        })
        changed = true
      }
    }
    if (note) {
      insertExcursionEvent(db, { storeId, excursionId: row.id, type: 'note', reason: note, actorUserId: ctx.actor.userId, now })
      db.prepare('UPDATE temperature_excursions SET updated_at = ? WHERE id = ? AND store_id = ?').run(now.toISOString(), row.id, storeId)
      writeAudit(db, {
        storeId,
        actorUserId: ctx.actor.userId,
        action: 'coldchain.excursion.noted',
        entityType: 'temperature_excursion',
        entityId: row.id,
        reason: note,
        now,
      })
      changed = true
    }
    return { ...buildExcursionView(ctx, excursionRow(db, storeId, id), { includeEvents: true }), ...(changed ? {} : { duplicate: true }) }
  })
}

interface ApplyDispositionResult {
  movementGroupId: string | null
  before: Record<StockState, number>
  after: Record<StockState, number>
}

/** Apply one lot's excursion disposition (movement + row update + event + audit). Caller must be inside the tx. */
function applyLotDisposition(
  ctx: ServiceContext,
  excursion: TemperatureExcursionRow,
  lotRow: TemperatureExcursionLotRow,
  disposition: Exclude<LotDisposition, 'pending'>,
  reason: string,
  now: Date,
): ApplyDispositionResult {
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const bd = businessDate(ctx)
  const qtyBase = Number(lotRow.qty_base)
  const before = lotBalances(db, lotRow.lot_id)
  // Pooled quarantine: the excursion's qty is a HOLD. Releasing/disposing it must leave enough
  // quarantined stock to cover every other hold on this lot (other pending excursion lots,
  // supplier-return disposition holds, supplier-return draft holds). `supplier_return` only
  // converts this row's hold type (no movement), so it cannot under-cover other holds.
  const holds = getQuarantineHoldSummary(db, storeId, lotRow.lot_id)
  const otherHeldQtyBase = Math.max(0, holds.totalHeldQtyBase - qtyBase)
  if (disposition !== 'supplier_return' && before.quarantined - qtyBase < otherHeldQtyBase) {
    throw conflict('QUARANTINE_HELD_BY_EXCURSION', 'Releasing/disposing this excursion quantity would consume quarantined stock held by another excursion or supplier-return hold', {
      ...holdDetails(holds),
      excursionLotId: lotRow.id,
      releasingQtyBase: qtyBase,
      otherHeldQtyBase,
    })
  }
  let movementGroupId: string | null = null
  let action: string
  let movementType: string | null = null
  let targetState: StockState | null = null
  if (disposition === 'released_saleable') {
    if (before.quarantined < qtyBase) {
      throw conflict('INSUFFICIENT_QUARANTINE', `Only ${before.quarantined} quarantined base unit(s) remain for this lot; the excursion's ${qtyBase} unit(s) cannot all be released`, {
        lotId: lotRow.lot_id,
        excursionId: excursion.id,
        requiredQtyBase: qtyBase,
        quarantinedQtyBase: before.quarantined,
      })
    }
    movementType = 'cold_excursion_release'
    targetState = 'saleable'
    action = 'inventory.lot.cold_excursion_released'
  } else if (disposition === 'disposed') {
    if (before.quarantined < qtyBase) {
      throw conflict('INSUFFICIENT_QUARANTINE', `Only ${before.quarantined} quarantined base unit(s) remain for this lot; the excursion's ${qtyBase} unit(s) cannot all be disposed`, {
        lotId: lotRow.lot_id,
        excursionId: excursion.id,
        requiredQtyBase: qtyBase,
        quarantinedQtyBase: before.quarantined,
      })
    }
    movementType = 'cold_excursion_dispose'
    targetState = 'disposed'
    action = 'inventory.lot.cold_excursion_disposed'
  } else {
    // supplier_return: stock stays quarantined for the existing EXP-02 supplier-return flow (never saleable).
    action = 'inventory.lot.cold_excursion_supplier_return_marked'
  }
  if (movementType && targetState) {
    movementGroupId = moveStockState(db, {
      storeId,
      lotId: lotRow.lot_id,
      productId: lotRow.product_id,
      type: movementType,
      from: 'quarantined',
      to: targetState,
      qtyBase,
      sourceType: 'temperature_excursion',
      sourceId: excursion.id,
      reason: `Cold-storage excursion disposition (${disposition}): ${reason}`,
      actorUserId: ctx.actor.userId,
      businessDate: bd,
      now,
    })
  }
  const after = lotBalances(db, lotRow.lot_id)
  const nowStr = now.toISOString()
  db.prepare(
    'UPDATE temperature_excursion_lots SET disposition = ?, disposition_reason = ?, disposition_by = ?, disposition_at = ? WHERE id = ? AND excursion_id = ? AND store_id = ?',
  ).run(disposition, reason, ctx.actor.userId, nowStr, lotRow.id, excursion.id, storeId)
  insertExcursionEvent(db, {
    storeId,
    excursionId: excursion.id,
    type: 'lot_disposition',
    disposition,
    qtyBase,
    lotId: lotRow.lot_id,
    reason,
    actorUserId: ctx.actor.userId,
    now,
  })
  writeAudit(db, {
    storeId,
    actorUserId: ctx.actor.userId,
    action,
    entityType: 'lot',
    entityId: lotRow.lot_id,
    reason,
    before: { balances: before, excursionDisposition: lotRow.disposition, qtyBase },
    after: {
      balances: after,
      excursionDisposition: disposition,
      qtyBase,
      excursionId: excursion.id,
      movementGroupId,
      stockRemainsQuarantined: disposition === 'supplier_return',
      otherHeldQtyBase,
      holdsAtDisposition: holdDetails(getQuarantineHoldSummary(db, storeId, lotRow.lot_id)),
    },
    now,
  })
  return { movementGroupId, before, after }
}

export function disposeTemperatureExcursionLot(
  ctx: ServiceContext,
  excursionId: string,
  lotId: string,
  input: { disposition?: string; reason?: string },
): TemperatureExcursionView & { duplicate?: boolean } {
  assertPermission(ctx, REVIEW_PERMISSION)
  return withImmediate(ctx.db, () => {
    const db = ctx.db
    const storeId = ctx.actor.storeId
    const now = ctx.now()
    const excursion = excursionRow(db, storeId, excursionId)
    const disposition = input.disposition
    if (!disposition || !['released_saleable', 'disposed', 'supplier_return'].includes(disposition)) {
      throw badRequest('INVALID_DISPOSITION', 'disposition must be released_saleable, disposed or supplier_return')
    }
    const reason = requireText(input.reason, 'reason', 500)
    const lotRow = db
      .prepare('SELECT * FROM temperature_excursion_lots WHERE excursion_id = ? AND lot_id = ? AND store_id = ?')
      .get(excursionId, lotId, storeId) as TemperatureExcursionLotRow | undefined
    if (!lotRow) throw notFound('Excursion lot')
    if (lotRow.disposition !== 'pending') {
      if (lotRow.disposition === disposition) {
        return { ...buildExcursionView(ctx, excursion, { includeEvents: true }), duplicate: true }
      }
      throw conflict('LOT_ALREADY_DISPOSITIONED', `This lot was already dispositioned as ${lotRow.disposition}`, {
        excursionId,
        lotId,
        disposition: lotRow.disposition,
      })
    }
    if (excursion.status === 'resolved') throw conflict('EXCURSION_ALREADY_RESOLVED', 'This excursion is already resolved', { excursionId })
    applyLotDisposition(ctx, excursion, lotRow, disposition as Exclude<LotDisposition, 'pending'>, reason, now)
    db.prepare('UPDATE temperature_excursions SET updated_at = ? WHERE id = ? AND store_id = ?').run(now.toISOString(), excursionId, storeId)
    return buildExcursionView(ctx, excursionRow(db, storeId, excursionId), { includeEvents: true })
  })
}

function resolutionOutcome(lots: TemperatureExcursionLotRow[]): ResolutionDisposition {
  if (lots.length === 0) return 'no_affected_lots'
  const set = new Set(lots.map((lot) => lot.disposition))
  if (set.size === 1) return [...set][0] as ResolutionDisposition
  return 'mixed'
}

/**
 * Close the excursion review. Pending lots are dispositioned first (all with
 * the supplied `disposition` if provided, or they must already have individual
 * dispositions). Requires `inventory.temperature.review` and a non-empty reason.
 * Repeating the same resolution is idempotent; a conflicting one is rejected.
 */
export function resolveTemperatureExcursion(
  ctx: ServiceContext,
  excursionId: string,
  input: { disposition?: string; reason?: string },
): TemperatureExcursionView & { duplicate?: boolean } {
  assertPermission(ctx, REVIEW_PERMISSION)
  return withImmediate(ctx.db, () => {
    const db = ctx.db
    const storeId = ctx.actor.storeId
    const now = ctx.now()
    const nowStr = now.toISOString()
    const reason = requireText(input.reason, 'reason', 500)
    const excursion = excursionRow(db, storeId, excursionId)
    const lotRows = db.prepare('SELECT * FROM temperature_excursion_lots WHERE excursion_id = ? AND store_id = ? ORDER BY id ASC').all(excursionId, storeId) as unknown as TemperatureExcursionLotRow[]
    const pending = lotRows.filter((lot) => lot.disposition === 'pending')
    const requested = input.disposition
    if (excursion.status === 'resolved') {
      if (excursion.resolution_reason === reason && (requested === undefined || requested === excursion.resolution_disposition || requested === 'no_affected_lots')) {
        return { ...buildExcursionView(ctx, excursion, { includeEvents: true }), duplicate: true }
      }
      throw conflict('EXCURSION_ALREADY_RESOLVED', 'This excursion is already resolved with a different outcome/reason', {
        excursionId,
        resolutionDisposition: excursion.resolution_disposition,
      })
    }
    if (pending.length > 0) {
      if (!requested || !['released_saleable', 'disposed', 'supplier_return'].includes(requested)) {
        throw conflict('PENDING_LOT_DISPOSITIONS', 'Every affected lot must be dispositioned before the excursion can be resolved', {
          excursionId,
          pendingLotIds: pending.map((lot) => lot.lot_id),
          hint: 'Pass disposition (released_saleable|disposed|supplier_return) to resolve all pending lots, or disposition each lot first.',
        })
      }
      for (const lotRow of pending) {
        applyLotDisposition(ctx, excursion, lotRow, requested as Exclude<LotDisposition, 'pending'>, reason, now)
      }
    } else if (requested && !['released_saleable', 'disposed', 'supplier_return', 'mixed', 'no_affected_lots'].includes(requested)) {
      throw badRequest('INVALID_DISPOSITION', 'disposition must be released_saleable, disposed, supplier_return, mixed or no_affected_lots')
    }
    const latestLots = db.prepare('SELECT * FROM temperature_excursion_lots WHERE excursion_id = ? AND store_id = ?').all(excursionId, storeId) as unknown as TemperatureExcursionLotRow[]
    const outcome = resolutionOutcome(latestLots)
    db.prepare(
      "UPDATE temperature_excursions SET status = 'resolved', resolution_disposition = ?, resolution_reason = ?, resolved_by = ?, resolved_at = ?, updated_at = ? WHERE id = ? AND store_id = ?",
    ).run(outcome, reason, ctx.actor.userId, nowStr, nowStr, excursionId, storeId)
    insertExcursionEvent(db, {
      storeId,
      excursionId,
      type: 'resolved',
      disposition: outcome,
      reason,
      actorUserId: ctx.actor.userId,
      now,
    })
    writeAudit(db, {
      storeId,
      actorUserId: ctx.actor.userId,
      action: 'coldchain.excursion.resolved',
      entityType: 'temperature_excursion',
      entityId: excursionId,
      reason,
      before: { status: 'pending_review', pendingLotCount: pending.length },
      after: {
        status: 'resolved',
        resolutionDisposition: outcome,
        resolutionReason: reason,
        resolvedBy: ctx.actor.userId,
        affectedLotCount: latestLots.length,
        remainingQuarantinedBase: latestLots.filter((lot) => lot.disposition === 'supplier_return').reduce((sum, lot) => sum + Number(lot.qty_base), 0),
      },
      now,
    })
    return buildExcursionView(ctx, excursionRow(db, storeId, excursionId), { includeEvents: true })
  })
}

/** Count of open review items for dashboards/UI badges. */
export function temperatureSummary(ctx: ServiceContext): {
  businessDate: string
  pendingExcursions: number
  resolvedExcursions: number
  locations: number
  activeLocations: number
  logsToday: number
  latestLog: TemperatureLogView | null
  quarantineQtyBase: number
} {
  assertPermission(ctx, READ_PERMISSION)
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const bd = businessDate(ctx)
  const now = ctx.now()
  const pending = Number((db.prepare("SELECT COUNT(*) AS c FROM temperature_excursions WHERE store_id = ? AND status = 'pending_review'").get(storeId) as { c: number }).c)
  const resolved = Number((db.prepare("SELECT COUNT(*) AS c FROM temperature_excursions WHERE store_id = ? AND status = 'resolved'").get(storeId) as { c: number }).c)
  const locations = Number((db.prepare('SELECT COUNT(*) AS c FROM storage_locations WHERE store_id = ?').get(storeId) as { c: number }).c)
  const active = Number((db.prepare('SELECT COUNT(*) AS c FROM storage_locations WHERE store_id = ? AND active = 1').get(storeId) as { c: number }).c)
  const logsToday = Number((db.prepare('SELECT COUNT(*) AS c FROM temperature_logs WHERE store_id = ? AND observed_at >= ? AND observed_at <= ?').get(storeId, `${bd}T00:00:00.000Z`, `${bd}T23:59:59.999Z`) as { c: number }).c)
  const latest = db.prepare('SELECT * FROM temperature_logs WHERE store_id = ? ORDER BY observed_at DESC, created_at DESC, rowid DESC LIMIT 1').get(storeId) as TemperatureLogRow | undefined
  const quarantine = Number(
    (
      db
        .prepare(
          "SELECT COALESCE(SUM(el.qty_base), 0) AS q FROM temperature_excursion_lots el JOIN temperature_excursions e ON e.id = el.excursion_id WHERE el.store_id = ? AND el.disposition = 'pending' AND e.status = 'pending_review'",
        )
        .get(storeId) as { q: number }
    ).q,
  )
  void now
  return {
    businessDate: bd,
    pendingExcursions: pending,
    resolvedExcursions: resolved,
    locations,
    activeLocations: active,
    logsToday,
    latestLog: latest ? buildLogView(ctx, latest) : null,
    quarantineQtyBase: quarantine,
  }
}
