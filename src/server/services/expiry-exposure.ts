/**
 * EXP-05 — expiry exposure, aging and realized recovery reporting.
 *
 * Reuses the existing authoritative ledgers and services (no parallel stock/claim state):
 *  - Stock exposure at asOf = stock_movements business_date <= asOf, per lot, valued at landed cost
 *    with the same per-lot rounding as the RPT-02 inventory report (hidden source of truth for INV-05).
 *  - Claim / recovery state at asOf = supplier_returns dispatched on/before asOf, with supplier_return_events
 *    filtered by their persisted business_date <= asOf (EXP-03/EXP-04 reconciliation).
 *  - Credit-note recovery is reconciled to the supplier ledger (`ledger_entries` credit_note rows,
 *    doc_type='supplier_return', doc_date <= asOf); replacement recovery to the claim event's value.
 *  - Owner = latest OPEN expiry_followup_tasks row for the lot (try claim-specific task first for a claim).
 * No recovered value is added to stock exposure: a returned unit appears once in its stock state
 * (returned = claim state) at landed cost, realized credits/replacements are separate flow metrics, and
 * a replacement receipt is a new lot counted once by its own state. Disposed stock is excluded from
 * at-risk value but shown so at-risk + disposed reconciles exactly to the inventory report.
 */
import * as XLSX from 'xlsx'
import type { Db } from '../db'
import { withImmediate } from '../db'
import type { ServiceContext } from '../context'
import { assertPermission, businessDate } from '../context'
import { badRequest, notFound } from '../../shared/errors'
import { addDays, daysBetween, isIsoDate } from '../../shared/dates'
import { roundHalfUp } from '../../shared/money'
import { writeAudit } from '../audit'
import { assertAnyPermission } from './finance'
import { inventoryReport, storeInfo, toCsv, type CsvExportResult } from './reports'
import {
  EXPIRY_BUCKET_KEYS,
  bucketForDays,
  deriveReturnStatus,
  reconcileSupplierReturn,
  type ExpiryBucket,
  type SupplierReturnEventRow,
} from './expiry'
import {
  listExpiryAssignees,
  loadExpiryFollowups,
  loadOpenFollowupIndex,
  type ExpiryFollowupView,
} from './expiry-followups'

const REPORT_KEY = 'expiry_exposure'
const EXPOSURE_STATE_KEYS = ['saleable', 'reserved', 'quarantined', 'expired', 'recalled', 'returned', 'in_transit', 'disposed'] as const
type ExposureState = (typeof EXPOSURE_STATE_KEYS)[number]
export const CLAIM_AGING_BUCKET_KEYS = ['current', 'overdue_1_30', 'overdue_31_60', 'overdue_61_plus'] as const
export type ClaimAgingBucket = (typeof CLAIM_AGING_BUCKET_KEYS)[number]
export type DeadlineStatus = 'open' | 'passed' | 'unknown'
export const EXPOSURE_WINDOWS = ['30', '60', '90', 'all'] as const
export type ExposureWindow = (typeof EXPOSURE_WINDOWS)[number]

export interface ExpiryExposureInput {
  asOf?: string
  window?: string
  supplierId?: string
  rack?: string
  ownerId?: string
  productId?: string
  expiryBucket?: string
  overdueAfterDays?: number
  trendPoints?: number
  format?: string
  view?: string
}

export interface ExpiryExposureLot {
  lotId: string
  productId: string
  skuCode: string
  productName: string
  batchNo: string
  expiryDate: string
  expiryPrecision: string
  daysToExpiry: number
  bucket: ExpiryBucket
  expired: boolean
  supplierId: string | null
  supplierName: string | null
  rack: string
  ownerUserId: string | null
  ownerName: string
  taskId: string | null
  taskDueDate: string | null
  openTaskCount: number
  returnWindowDays: number | null
  returnTermsVerified: boolean
  termUnknown: boolean
  returnDeadline: string | null
  daysToReturnDeadline: number | null
  returnEligible: boolean
  deadlinePassed: boolean
  deadlineStatus: DeadlineStatus
  states: Record<ExposureState, number>
  totalQtyBase: number
  atRiskQtyBase: number
  totalCostValuePaise: number
  atRiskStockValuePaise: number
  saleableValuePaise: number
  quarantinedValuePaise: number
  blockedValuePaise: number
  claimStateValuePaise: number
  otherOnHandValuePaise: number
  disposedValuePaise: number
  expiredValuePaise: number
  returnWindowOpenValuePaise: number
  deadlinePassedValuePaise: number
  termsUnknownValuePaise: number
}

export interface ExpiryExposureClaim {
  returnId: string
  returnNo: string
  supplierId: string
  supplierName: string
  lotId: string
  productId: string
  skuCode: string
  productName: string
  batchNo: string
  expiryDate: string
  rack: string
  qtyBase: number
  expectedValuePaise: number
  acceptedQty: number
  rejectedQty: number
  pendingQty: number
  acceptedValuePaise: number
  rejectedValuePaise: number
  pendingValuePaise: number
  claimableValuePaise: number
  creditedPaise: number
  replacementQty: number
  replacementValuePaise: number
  writtenOffPaise: number
  realizedRecoveryPaise: number
  unrealizedRecoveryPaise: number
  unrecoverableValuePaise: number
  /** max(0, rejected value + realized + written-off − expected): legacy/direct rows that over-settled a claim; identity fails when > 0. */
  overSettlementPaise: number
  outstandingClaimPaise: number
  recoveryRateBp: number | null
  approvedRecoveryRateBp: number | null
  status: string
  dispatchedDate: string
  claimAgeDays: number
  agingBucket: ClaimAgingBucket
  overdue: boolean
  ownerUserId: string | null
  ownerName: string
  taskId: string | null
  taskDueDate: string | null
  openTaskCount: number
  eventCount: number
}

export interface ExpiryGroupRow {
  key: string
  label: string
  ownerUserId?: string | null
  supplierId?: string | null
  lotCount: number
  atRiskStockValuePaise: number
  saleableValuePaise: number
  quarantinedValuePaise: number
  blockedValuePaise: number
  claimStateValuePaise: number
  expiredValuePaise: number
  returnWindowOpenValuePaise: number
  openTasks: number
  overdueTasks: number
  claimCount: number
  claimExpectedValuePaise: number
  claimRealizedRecoveryPaise: number
  claimUnrealizedRecoveryPaise: number
  overdueUnrealizedPaise: number
}

interface StockRow {
  [key: string]: unknown
  id: string
  product_id: string
  supplier_id: string | null
  batch_no: string
  expiry_date: string
  expiry_precision: string
  rack: string | null
  landed_cost_micros: number
  product_name: string
  sku_code: string
  product_default_rack: string | null
  supplier_name: string | null
  return_window_days: number | null
  return_terms_verified: number | null
  supplier_active: number | null
  states: Record<ExposureState, number>
}

interface ClaimRow {
  id: string
  return_no: string
  supplier_id: string
  lot_id: string
  product_id: string
  qty_base: number
  expected_value_paise: number
  reason: string
  status: string
  dispatched_at: string | null
  supplier_name: string
  batch_no: string
  expiry_date: string
  lot_rack: string | null
  sku_code: string
  product_name: string
  product_default_rack: string | null
  dispatch_date: string | null
}

interface StockFilters {
  window: ExposureWindow
  supplierId?: string
  rack?: string
  productId?: string
  ownerId?: string
  expiryBucket?: ExpiryBucket
}

interface StockSnapshot {
  lots: ExpiryExposureLot[]
  buckets: Array<Record<string, unknown>>
  deadlineBuckets: Array<Record<string, unknown>>
  totals: Record<string, number>
}

function num(value: unknown): number {
  return Number(value ?? 0)
}

function costValue(micros: number, qty: number): number {
  return roundHalfUp(BigInt(Math.max(0, Math.trunc(micros))) * BigInt(Math.max(0, Math.trunc(qty))), 1_000_000n)
}

function bucketLabel(key: string): string {
  if (key === 'expired') return 'Expired'
  if (key === '<=30') return '≤ 30 days'
  if (key === '<=60') return '31–60 days'
  if (key === '<=90') return '61–90 days'
  if (key === '>90') return '> 90 days'
  if (key === 'current') return 'Current (within overdue threshold)'
  if (key === 'overdue_1_30') return 'Overdue 1–30 days'
  if (key === 'overdue_31_60') return 'Overdue 31–60 days'
  if (key === 'overdue_61_plus') return 'Overdue 61+ days'
  if (key === 'open') return 'Return window open'
  if (key === 'passed') return 'Return deadline passed'
  if (key === 'unknown') return 'Supplier terms unverified'
  return key
}

function ownerNameFor(owners: Map<string, string>, id: string | null): string {
  if (!id) return 'Unassigned'
  return owners.get(id) ?? 'Unassigned'
}

function stockSnapshot(ctx: ServiceContext, asOf: string, filters: StockFilters): StockSnapshot {
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const ownerIndex = loadOpenFollowupIndex(db, storeId)
  const allAssignees = listExpiryAssignees(db, storeId)
  const owners = new Map(allAssignees.map((u) => [u.id, u.displayName]))
  const stateSelect = EXPOSURE_STATE_KEYS.map((s) => `COALESCE(SUM(CASE WHEN m.state = '${s}' THEN m.qty_delta ELSE 0 END), 0) AS ${s}`).join(', ')
  const where: string[] = ['l.store_id = ?']
  const params: unknown[] = [asOf, storeId]
  if (filters.supplierId) {
    where.push('l.supplier_id = ?')
    params.push(filters.supplierId)
  }
  if (filters.productId) {
    where.push('l.product_id = ?')
    params.push(filters.productId)
  }
  if (filters.rack) {
    where.push("COALESCE(NULLIF(l.rack, ''), NULLIF(p.default_rack, ''), 'Unassigned') = ?")
    params.push(filters.rack)
  }
  const rows = db
    .prepare(
      `SELECT l.id, l.product_id, l.supplier_id, l.batch_no, l.expiry_date, l.expiry_precision, l.rack, l.landed_cost_micros,
              p.name AS product_name, p.sku_code AS sku_code, p.default_rack AS product_default_rack,
              s.name AS supplier_name, s.return_window_days AS return_window_days, s.return_terms_verified AS return_terms_verified, s.active AS supplier_active,
              ${stateSelect}
       FROM lots l JOIN products p ON p.id = l.product_id
       LEFT JOIN suppliers s ON s.id = l.supplier_id AND s.store_id = l.store_id
       LEFT JOIN stock_movements m ON m.lot_id = l.id AND m.business_date <= ?
       WHERE ${where.join(' AND ')}
       GROUP BY l.id
       ORDER BY l.expiry_date ASC, p.name COLLATE NOCASE, l.batch_no, l.id`,
    )
    .all(...(params as never[])) as unknown as StockRow[]

  const lots: ExpiryExposureLot[] = []
  for (const row of rows) {
    const states = Object.fromEntries(EXPOSURE_STATE_KEYS.map((s) => [s, Math.max(0, num(row[s]))])) as Record<ExposureState, number>
    const totalQty = EXPOSURE_STATE_KEYS.reduce((sum, s) => sum + states[s], 0)
    if (totalQty <= 0) continue
    const daysToExpiry = daysBetween(asOf, row.expiry_date)
    const bucket = bucketForDays(daysToExpiry)
    if (filters.window !== 'all' && daysToExpiry > Number(filters.window)) continue
    if (filters.expiryBucket && bucket !== filters.expiryBucket) continue
    const openTask = ownerIndex.byLot.get(row.id) ?? null
    const ownerId = openTask?.assigneeUserId ?? null
    if (filters.ownerId) {
      if (filters.ownerId === 'unassigned') {
        if (ownerId !== null) continue
      } else if (ownerId !== filters.ownerId) continue
    }
    const micros = num(row.landed_cost_micros)
    const totalCost = costValue(micros, totalQty)
    const disposedValue = costValue(micros, states.disposed)
    const atRiskValue = totalCost - disposedValue
    const saleableValue = costValue(micros, states.saleable)
    const quarantinedValue = costValue(micros, states.quarantined)
    const blockedValue = costValue(micros, states.expired + states.recalled)
    const claimStateValue = costValue(micros, states.returned)
    const otherOnHand = atRiskValue - saleableValue - quarantinedValue - blockedValue - claimStateValue
    const verified = row.supplier_id !== null && Number(row.return_terms_verified ?? 0) === 1
    const termUnknown = !verified
    const windowDays = row.supplier_id ? Number(row.return_window_days ?? 0) : null
    const returnDeadline = verified && windowDays !== null ? addDays(row.expiry_date, -windowDays) : null
    const daysToReturnDeadline = returnDeadline ? daysBetween(asOf, returnDeadline) : null
    const returnEligible = returnDeadline !== null && asOf <= returnDeadline
    const deadlinePassed = returnDeadline !== null && !returnEligible
    const deadlineStatus: DeadlineStatus = termUnknown ? 'unknown' : returnEligible ? 'open' : 'passed'
    const expired = daysToExpiry < 0
    lots.push({
      lotId: row.id,
      productId: row.product_id,
      skuCode: row.sku_code,
      productName: row.product_name,
      batchNo: row.batch_no,
      expiryDate: row.expiry_date,
      expiryPrecision: row.expiry_precision,
      daysToExpiry,
      bucket,
      expired,
      supplierId: row.supplier_id,
      supplierName: row.supplier_name,
      rack: row.rack || row.product_default_rack || 'Unassigned',
      ownerUserId: ownerId,
      ownerName: ownerNameFor(owners, ownerId),
      taskId: openTask?.id ?? null,
      taskDueDate: openTask?.dueDate ?? null,
      openTaskCount: ownerIndex.openByLot.get(row.id)?.length ?? 0,
      returnWindowDays: windowDays,
      returnTermsVerified: verified,
      termUnknown,
      returnDeadline,
      daysToReturnDeadline,
      returnEligible,
      deadlinePassed,
      deadlineStatus,
      states,
      totalQtyBase: totalQty,
      atRiskQtyBase: totalQty - states.disposed,
      totalCostValuePaise: totalCost,
      atRiskStockValuePaise: atRiskValue,
      saleableValuePaise: saleableValue,
      quarantinedValuePaise: quarantinedValue,
      blockedValuePaise: blockedValue,
      claimStateValuePaise: claimStateValue,
      otherOnHandValuePaise: otherOnHand,
      disposedValuePaise: disposedValue,
      expiredValuePaise: expired ? atRiskValue : 0,
      returnWindowOpenValuePaise: returnEligible ? atRiskValue : 0,
      deadlinePassedValuePaise: deadlinePassed ? atRiskValue : 0,
      termsUnknownValuePaise: termUnknown ? atRiskValue : 0,
    })
  }

  const sum = (pick: (lot: ExpiryExposureLot) => number) => lots.reduce((total, lot) => total + pick(lot), 0)
  const totals = {
    lotCount: lots.length,
    totalQtyBase: sum((l) => l.totalQtyBase),
    atRiskQtyBase: sum((l) => l.atRiskQtyBase),
    totalCostValuePaise: sum((l) => l.totalCostValuePaise),
    atRiskStockValuePaise: sum((l) => l.atRiskStockValuePaise),
    saleableValuePaise: sum((l) => l.saleableValuePaise),
    quarantinedValuePaise: sum((l) => l.quarantinedValuePaise),
    blockedValuePaise: sum((l) => l.blockedValuePaise),
    claimStateValuePaise: sum((l) => l.claimStateValuePaise),
    otherOnHandValuePaise: sum((l) => l.otherOnHandValuePaise),
    disposedValuePaise: sum((l) => l.disposedValuePaise),
    expiredValuePaise: sum((l) => l.expiredValuePaise),
    returnWindowOpenValuePaise: sum((l) => l.returnWindowOpenValuePaise),
    deadlinePassedValuePaise: sum((l) => l.deadlinePassedValuePaise),
    termsUnknownValuePaise: sum((l) => l.termsUnknownValuePaise),
    openTaskCount: lots.reduce((total, lot) => total + lot.openTaskCount, 0),
    unassignedLotCount: lots.filter((lot) => lot.ownerUserId === null).length,
    unassignedValuePaise: sum((lot) => (lot.ownerUserId === null ? lot.atRiskStockValuePaise : 0)),
    expiredLotCount: lots.filter((lot) => lot.expired).length,
    expiringSoonValuePaise: sum((lot) => (lot.daysToExpiry >= 0 && lot.daysToExpiry <= 30 ? lot.atRiskStockValuePaise : 0)),
    expiringSoonLotCount: lots.filter((lot) => lot.daysToExpiry >= 0 && lot.daysToExpiry <= 30).length,
  }

  const buckets = EXPIRY_BUCKET_KEYS.map((key) => {
    const items = lots.filter((lot) => lot.bucket === key)
    return {
      key,
      label: bucketLabel(key),
      lotCount: items.length,
      totalQtyBase: items.reduce((s, i) => s + i.totalQtyBase, 0),
      atRiskQtyBase: items.reduce((s, i) => s + i.atRiskQtyBase, 0),
      atRiskStockValuePaise: items.reduce((s, i) => s + i.atRiskStockValuePaise, 0),
      saleableValuePaise: items.reduce((s, i) => s + i.saleableValuePaise, 0),
      quarantinedValuePaise: items.reduce((s, i) => s + i.quarantinedValuePaise, 0),
      blockedValuePaise: items.reduce((s, i) => s + i.blockedValuePaise, 0),
      claimStateValuePaise: items.reduce((s, i) => s + i.claimStateValuePaise, 0),
      expiredValuePaise: items.reduce((s, i) => s + i.expiredValuePaise, 0),
      returnWindowOpenValuePaise: items.reduce((s, i) => s + i.returnWindowOpenValuePaise, 0),
    }
  })

  const deadlineBuckets = (['open', 'passed', 'unknown'] as const).map((key) => {
    const items = lots.filter((lot) => lot.deadlineStatus === key)
    return {
      key,
      label: bucketLabel(key),
      lotCount: items.length,
      atRiskQtyBase: items.reduce((s, i) => s + i.atRiskQtyBase, 0),
      atRiskStockValuePaise: items.reduce((s, i) => s + i.atRiskStockValuePaise, 0),
      saleableValuePaise: items.reduce((s, i) => s + i.saleableValuePaise, 0),
      quarantinedValuePaise: items.reduce((s, i) => s + i.quarantinedValuePaise, 0),
      claimStateValuePaise: items.reduce((s, i) => s + i.claimStateValuePaise, 0),
    }
  })

  return { lots, buckets, deadlineBuckets, totals }
}

interface ClaimFilters {
  supplierId?: string
  productId?: string
  rack?: string
  lotId?: string
  ownerId?: string
}

interface ClaimSnapshot {
  claims: ExpiryExposureClaim[]
  overdueClaims: ExpiryExposureClaim[]
  claimAging: Array<Record<string, unknown>>
  recovery: Record<string, unknown>
}

function agingBucketFor(ageDays: number, overdueAfterDays: number): ClaimAgingBucket {
  if (ageDays <= overdueAfterDays) return 'current'
  if (ageDays <= overdueAfterDays + 30) return 'overdue_1_30'
  if (ageDays <= overdueAfterDays + 60) return 'overdue_31_60'
  return 'overdue_61_plus'
}

function claimSnapshot(ctx: ServiceContext, asOf: string, overdueAfterDays: number, filters: ClaimFilters): ClaimSnapshot {
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const ownerIndex = loadOpenFollowupIndex(db, storeId)
  const assignees = listExpiryAssignees(db, storeId)
  const owners = new Map(assignees.map((u) => [u.id, u.displayName]))

  const where: string[] = ["sr.store_id = ?", "sr.status NOT IN ('draft','cancelled')"]
  const params: unknown[] = [storeId]
  if (filters.supplierId) {
    where.push('sr.supplier_id = ?')
    params.push(filters.supplierId)
  }
  if (filters.productId) {
    where.push('sr.product_id = ?')
    params.push(filters.productId)
  }
  if (filters.lotId) {
    where.push('sr.lot_id = ?')
    params.push(filters.lotId)
  }
  const rows = db
    .prepare(
      `SELECT sr.id, sr.return_no, sr.supplier_id, sr.lot_id, sr.product_id, sr.qty_base, sr.expected_value_paise, sr.reason, sr.status, sr.dispatched_at,
              s.name AS supplier_name, l.batch_no, l.expiry_date, l.rack AS lot_rack, p.sku_code, p.name AS product_name, p.default_rack AS product_default_rack,
              (SELECT m.business_date FROM stock_movements m WHERE m.store_id = sr.store_id AND m.source_type = 'supplier_return' AND m.source_id = sr.id AND m.type = 'supplier_return_dispatch' AND m.qty_delta < 0 ORDER BY m.rowid ASC LIMIT 1) AS dispatch_date
       FROM supplier_returns sr
       JOIN suppliers s ON s.id = sr.supplier_id AND s.store_id = sr.store_id
       JOIN lots l ON l.id = sr.lot_id AND l.store_id = sr.store_id
       JOIN products p ON p.id = sr.product_id
       WHERE ${where.join(' AND ')}
       ORDER BY sr.dispatched_at ASC, sr.return_no ASC, sr.rowid ASC`,
    )
    .all(...(params as never[])) as unknown as ClaimRow[]

  const claims: ExpiryExposureClaim[] = []
  for (const row of rows) {
    const dispatchedDate = row.dispatch_date || (row.dispatched_at ? row.dispatched_at.slice(0, 10) : '')
    if (!dispatchedDate || dispatchedDate > asOf) continue
    const allEvents = db
      .prepare('SELECT * FROM supplier_return_events WHERE return_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(row.id) as unknown as Array<SupplierReturnEventRow & { business_date?: string | null }>
    const events = allEvents.filter((event) => (event.business_date ? event.business_date.slice(0, 10) : event.created_at.slice(0, 10)) <= asOf)
    const recon = reconcileSupplierReturn(row, events)
    // Derive the status from the events visible at asOf (historic snapshots must not use a later event).
    const status = deriveReturnStatus({ ...row, status: 'dispatched' }, recon)
    if (status === 'draft' || status === 'cancelled') continue
    const realized = recon.creditedPaise + recon.replacementValuePaise
    const rejectedValue = recon.rejectedValuePaise
    // Value still collectible as-of: accepted value (or full expected while no quantity decision) plus
    // any still-undecided quantity value, minus actual credits/replacements and write-offs. Rejected
    // value is not recoverable. This is the overdue/unresolved amount; it excludes pending-review value
    // only when the whole remaining quantity was rejected.
    const unrealized = Math.max(0, recon.expectedValuePaise - rejectedValue - realized - recon.writtenOffPaise)
    // Over-settlement guard (architect ruling): rejected + realized + writtenOff must never exceed the
    // expected value. Service writes prevent over-settlement, but direct/legacy rows can carry e.g.
    // rejected 60 + credit 70 against expected 120 (realized > accepted), or all-rejected + credit.
    // Never show a negative "unrecoverable"; expose the excess separately and fail the recovery check.
    const overSettlement = Math.max(0, rejectedValue + realized + recon.writtenOffPaise - recon.expectedValuePaise)
    const rawUnrecoverable = recon.expectedValuePaise - realized - unrealized
    const unrecoverable = Math.max(0, rawUnrecoverable)
    const claimable = recon.claimableValuePaise
    const ageDays = Math.max(0, daysBetween(dispatchedDate, asOf))
    const agingBucket = agingBucketFor(ageDays, overdueAfterDays)
    const overdue = unrealized > 0 && ageDays > overdueAfterDays
    const claimTask = ownerIndex.byReturn.get(row.id) ?? ownerIndex.byLot.get(row.lot_id) ?? null
    const ownerUserId = claimTask?.assigneeUserId ?? null
    const rack = row.lot_rack || row.product_default_rack || 'Unassigned'
    if (filters.rack && rack !== filters.rack) continue
    if (filters.ownerId) {
      if (filters.ownerId === 'unassigned') {
        if (ownerUserId !== null) continue
      } else if (ownerUserId !== filters.ownerId) continue
    }
    const recoveryRateBp = claimable > 0 ? roundHalfUp(BigInt(realized) * 10000n, BigInt(claimable)) : null
    const approvedRecoveryRateBp = recon.acceptedValuePaise > 0 ? roundHalfUp(BigInt(realized) * 10000n, BigInt(recon.acceptedValuePaise)) : null
    const openTasksOnClaim = ownerIndex.openByReturn.get(row.id) ?? []
    const openTasksOnLot = ownerIndex.openByLot.get(row.lot_id) ?? []
    const taskIds = new Set([...openTasksOnClaim, ...openTasksOnLot].map((task) => task.id))
    claims.push({
      returnId: row.id,
      returnNo: row.return_no,
      supplierId: row.supplier_id,
      supplierName: row.supplier_name,
      lotId: row.lot_id,
      productId: row.product_id,
      skuCode: row.sku_code,
      productName: row.product_name,
      batchNo: row.batch_no,
      expiryDate: row.expiry_date,
      rack,
      qtyBase: recon.qtyTotal,
      expectedValuePaise: recon.expectedValuePaise,
      acceptedQty: recon.acceptedQty,
      rejectedQty: recon.rejectedQty,
      pendingQty: recon.pendingQty,
      acceptedValuePaise: recon.acceptedValuePaise,
      rejectedValuePaise: rejectedValue,
      pendingValuePaise: recon.pendingValuePaise,
      claimableValuePaise: claimable,
      creditedPaise: recon.creditedPaise,
      replacementQty: recon.replacementQty,
      replacementValuePaise: recon.replacementValuePaise,
      writtenOffPaise: recon.writtenOffPaise,
      realizedRecoveryPaise: realized,
      unrealizedRecoveryPaise: unrealized,
      unrecoverableValuePaise: unrecoverable,
      overSettlementPaise: overSettlement,
      outstandingClaimPaise: recon.outstandingClaimPaise,
      recoveryRateBp,
      approvedRecoveryRateBp,
      status,
      dispatchedDate,
      claimAgeDays: ageDays,
      agingBucket,
      overdue,
      ownerUserId,
      ownerName: ownerNameFor(owners, ownerUserId),
      taskId: claimTask?.id ?? null,
      taskDueDate: claimTask?.dueDate ?? null,
      openTaskCount: taskIds.size,
      eventCount: events.length,
    })
  }

  claims.sort(
    (a, b) =>
      Number(b.overdue) - Number(a.overdue) ||
      b.claimAgeDays - a.claimAgeDays ||
      b.unrealizedRecoveryPaise - a.unrealizedRecoveryPaise ||
      a.returnNo.localeCompare(b.returnNo),
  )
  const overdueClaims = claims.filter((claim) => claim.overdue)

  const expectedValuePaise = claims.reduce((s, c) => s + c.expectedValuePaise, 0)
  const acceptedValuePaise = claims.reduce((s, c) => s + c.acceptedValuePaise, 0)
  const rejectedValuePaise = claims.reduce((s, c) => s + c.rejectedValuePaise, 0)
  const pendingValuePaise = claims.reduce((s, c) => s + c.pendingValuePaise, 0)
  const claimableValuePaise = claims.reduce((s, c) => s + c.claimableValuePaise, 0)
  const creditedPaise = claims.reduce((s, c) => s + c.creditedPaise, 0)
  const replacementValuePaise = claims.reduce((s, c) => s + c.replacementValuePaise, 0)
  const writtenOffPaise = claims.reduce((s, c) => s + c.writtenOffPaise, 0)
  const realizedRecoveryPaise = claims.reduce((s, c) => s + c.realizedRecoveryPaise, 0)
  const unrealizedRecoveryPaise = claims.reduce((s, c) => s + c.unrealizedRecoveryPaise, 0)
  const unrecoverableValuePaise = claims.reduce((s, c) => s + c.unrecoverableValuePaise, 0)
  const overSettlementValuePaise = claims.reduce((s, c) => s + c.overSettlementPaise, 0)
  const outstandingClaimPaise = claims.reduce((s, c) => s + c.outstandingClaimPaise, 0)
  const overdueUnrealizedPaise = overdueClaims.reduce((s, c) => s + c.unrealizedRecoveryPaise, 0)
  const identityDifferencePaise = expectedValuePaise - (realizedRecoveryPaise + unrealizedRecoveryPaise + unrecoverableValuePaise)
  const recovery = {
    claimCount: claims.length,
    overdueClaimCount: overdueClaims.length,
    expectedValuePaise,
    acceptedValuePaise,
    rejectedValuePaise,
    pendingValuePaise,
    claimableValuePaise,
    creditedPaise,
    replacementQty: claims.reduce((s, c) => s + c.replacementQty, 0),
    replacementValuePaise,
    writtenOffPaise,
    realizedRecoveryPaise,
    unrealizedRecoveryPaise,
    unrecoverableValuePaise,
    overSettlementValuePaise,
    overdueUnrealizedPaise,
    outstandingClaimPaise,
    recoveryRateBp: claimableValuePaise > 0 ? roundHalfUp(BigInt(realizedRecoveryPaise) * 10000n, BigInt(claimableValuePaise)) : null,
    approvedRecoveryRateBp: acceptedValuePaise > 0 ? roundHalfUp(BigInt(realizedRecoveryPaise) * 10000n, BigInt(acceptedValuePaise)) : null,
    identity: {
      formula: 'expectedValuePaise = realizedRecoveryPaise + unrealizedRecoveryPaise + unrecoverableValuePaise',
      expectedValuePaise,
      realizedRecoveryPaise,
      unrealizedRecoveryPaise,
      unrecoverableValuePaise,
      overSettlementValuePaise,
      differencePaise: identityDifferencePaise,
      reconciles: identityDifferencePaise === 0 && overSettlementValuePaise === 0,
    },
  }

  const claimAging = CLAIM_AGING_BUCKET_KEYS.map((key) => {
    const items = claims.filter((claim) => claim.unrealizedRecoveryPaise > 0 && claim.agingBucket === key)
    return {
      key,
      label: bucketLabel(key),
      claimCount: items.length,
      expectedValuePaise: items.reduce((s, i) => s + i.expectedValuePaise, 0),
      realizedRecoveryPaise: items.reduce((s, i) => s + i.realizedRecoveryPaise, 0),
      unrealizedRecoveryPaise: items.reduce((s, i) => s + i.unrealizedRecoveryPaise, 0),
      overdue: key !== 'current',
    }
  })

  return { claims, overdueClaims, claimAging, recovery }
}

function emptyGroup(key: string, label: string, extra: Partial<ExpiryGroupRow> = {}): ExpiryGroupRow {
  return {
    key,
    label,
    ...extra,
    lotCount: 0,
    atRiskStockValuePaise: 0,
    saleableValuePaise: 0,
    quarantinedValuePaise: 0,
    blockedValuePaise: 0,
    claimStateValuePaise: 0,
    expiredValuePaise: 0,
    returnWindowOpenValuePaise: 0,
    openTasks: 0,
    overdueTasks: 0,
    claimCount: 0,
    claimExpectedValuePaise: 0,
    claimRealizedRecoveryPaise: 0,
    claimUnrealizedRecoveryPaise: 0,
    overdueUnrealizedPaise: 0,
  }
}

function addLotToGroup(group: ExpiryGroupRow, lot: ExpiryExposureLot): void {
  group.lotCount += 1
  group.atRiskStockValuePaise += lot.atRiskStockValuePaise
  group.saleableValuePaise += lot.saleableValuePaise
  group.quarantinedValuePaise += lot.quarantinedValuePaise
  group.blockedValuePaise += lot.blockedValuePaise
  group.claimStateValuePaise += lot.claimStateValuePaise
  group.expiredValuePaise += lot.expiredValuePaise
  group.returnWindowOpenValuePaise += lot.returnWindowOpenValuePaise
}

function addClaimToGroup(group: ExpiryGroupRow, claim: ExpiryExposureClaim): void {
  group.claimCount += 1
  group.claimExpectedValuePaise += claim.expectedValuePaise
  group.claimRealizedRecoveryPaise += claim.realizedRecoveryPaise
  group.claimUnrealizedRecoveryPaise += claim.unrealizedRecoveryPaise
  group.overdueUnrealizedPaise += claim.overdue ? claim.unrealizedRecoveryPaise : 0
}

function buildExposureReport(ctx: ServiceContext, input: ExpiryExposureInput, options: { skipTrends?: boolean } = {}): Record<string, any> {
  assertPermission(ctx, 'report.inventory')
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const businessDateValue = businessDate(ctx)
  const asOf = input.asOf?.trim() || businessDateValue
  if (!isIsoDate(asOf)) throw badRequest('INVALID_DATE', 'asOf must be a real ISO date (YYYY-MM-DD)')
  const window = (input.window?.trim() || '90') as ExposureWindow
  if (!EXPOSURE_WINDOWS.includes(window)) throw badRequest('INVALID_WINDOW', 'window must be 30, 60, 90 or all')
  if (input.expiryBucket && !EXPIRY_BUCKET_KEYS.includes(input.expiryBucket as ExpiryBucket)) {
    throw badRequest('INVALID_EXPIRY_BUCKET', `expiryBucket must be one of: ${EXPIRY_BUCKET_KEYS.join(', ')}`)
  }
  const overdueAfterDays = input.overdueAfterDays === undefined ? 30 : Number(input.overdueAfterDays)
  if (!Number.isInteger(overdueAfterDays) || overdueAfterDays < 0 || overdueAfterDays > 365) {
    throw badRequest('INVALID_OVERDUE_AFTER_DAYS', 'overdueAfterDays must be an integer from 0 to 365')
  }
  const trendPoints = input.trendPoints === undefined ? 8 : Number(input.trendPoints)
  if (!Number.isInteger(trendPoints) || trendPoints < 1 || trendPoints > 13) throw badRequest('INVALID_TREND_POINTS', 'trendPoints must be an integer from 1 to 13')
  const supplierId = input.supplierId?.trim() || undefined
  const rack = input.rack?.trim() || undefined
  const ownerId = input.ownerId?.trim() || undefined
  const productId = input.productId?.trim() || undefined
  const expiryBucket = (input.expiryBucket?.trim() || undefined) as ExpiryBucket | undefined

  const stockFilters: StockFilters = { window, supplierId, rack, ownerId, productId, expiryBucket }
  const stock = stockSnapshot(ctx, asOf, stockFilters)
  const claimSnap = claimSnapshot(ctx, asOf, overdueAfterDays, { supplierId, productId, rack, ownerId })
  const recovery = claimSnap.recovery as Record<string, any>
  const owners = new Map(listExpiryAssignees(db, storeId).map((u) => [u.id, u.displayName]))

  /* ---- open task stats for the owner dimension & alerts ---- */
  const openIndex = loadOpenFollowupIndex(db, storeId)
  const allOpenTasks = [...new Map([...openIndex.openByLot.values()].flat().map((task) => [task.id, task])).values()]
  const overdueOpenTasks = allOpenTasks.filter((task) => task.dueDate !== null && task.dueDate < asOf)
  const ownerTaskStats = new Map<string, { open: number; overdue: number }>()
  for (const task of allOpenTasks) {
    const entry = ownerTaskStats.get(task.assigneeUserId) ?? { open: 0, overdue: 0 }
    entry.open += 1
    if (task.dueDate !== null && task.dueDate < asOf) entry.overdue += 1
    ownerTaskStats.set(task.assigneeUserId, entry)
  }
  const lotOverdueTasks = (lotId: string) => (openIndex.openByLot.get(lotId) ?? []).filter((task) => task.dueDate !== null && task.dueDate < asOf).length

  /* ---- group rows: supplier, rack, owner ---- */
  const supplierMap = new Map<string, ExpiryGroupRow>()
  const rackMap = new Map<string, ExpiryGroupRow>()
  const ownerMap = new Map<string, ExpiryGroupRow>()
  ownerMap.set('unassigned', emptyGroup('unassigned', 'Unassigned', { ownerUserId: null }))
  for (const user of listExpiryAssignees(db, storeId)) {
    const stats = ownerTaskStats.get(user.id)
    if (stats) ownerMap.set(user.id, emptyGroup(user.id, user.displayName, { ownerUserId: user.id }))
  }
  for (const lot of stock.lots) {
    const sk = lot.supplierId ?? 'none'
    if (!supplierMap.has(sk)) supplierMap.set(sk, emptyGroup(sk, lot.supplierName ?? 'No supplier', { supplierId: lot.supplierId }))
    const sg = supplierMap.get(sk)!
    addLotToGroup(sg, lot)
    sg.openTasks += lot.openTaskCount
    sg.overdueTasks += lotOverdueTasks(lot.lotId)

    const rk = lot.rack || 'Unassigned'
    if (!rackMap.has(rk)) rackMap.set(rk, emptyGroup(rk, rk))
    const rg = rackMap.get(rk)!
    addLotToGroup(rg, lot)
    rg.openTasks += lot.openTaskCount
    rg.overdueTasks += lotOverdueTasks(lot.lotId)

    const ok = lot.ownerUserId ?? 'unassigned'
    if (!ownerMap.has(ok)) ownerMap.set(ok, emptyGroup(ok, lot.ownerName, { ownerUserId: lot.ownerUserId }))
    addLotToGroup(ownerMap.get(ok)!, lot)
  }
  for (const claim of claimSnap.claims) {
    if (!supplierMap.has(claim.supplierId)) supplierMap.set(claim.supplierId, emptyGroup(claim.supplierId, claim.supplierName, { supplierId: claim.supplierId }))
    addClaimToGroup(supplierMap.get(claim.supplierId)!, claim)

    const rk = claim.rack || 'Unassigned'
    if (!rackMap.has(rk)) rackMap.set(rk, emptyGroup(rk, rk))
    addClaimToGroup(rackMap.get(rk)!, claim)

    const ok = claim.ownerUserId ?? 'unassigned'
    if (!ownerMap.has(ok)) ownerMap.set(ok, emptyGroup(ok, claim.ownerName, { ownerUserId: claim.ownerUserId }))
    addClaimToGroup(ownerMap.get(ok)!, claim)
  }
  for (const [key, group] of ownerMap) {
    const stats = key === 'unassigned' ? { open: 0, overdue: 0 } : ownerTaskStats.get(key) ?? { open: 0, overdue: 0 }
    group.openTasks = stats.open
    group.overdueTasks = stats.overdue
  }
  const sortGroups = (map: Map<string, ExpiryGroupRow>) =>
    [...map.values()].sort(
      (a, b) =>
        b.atRiskStockValuePaise + b.claimUnrealizedRecoveryPaise - (a.atRiskStockValuePaise + a.claimUnrealizedRecoveryPaise) ||
        a.label.localeCompare(b.label) ||
        a.key.localeCompare(b.key),
    )
  const bySupplier = sortGroups(supplierMap)
  const byRack = sortGroups(rackMap)
  const byOwner = [...ownerMap.values()].sort(
    (a, b) => b.overdueUnrealizedPaise - a.overdueUnrealizedPaise || b.atRiskStockValuePaise - a.atRiskStockValuePaise || a.label.localeCompare(b.label),
  )

  /* ---- reconciliation to the authoritative INV-05 inventory report, claims and ledger ---- */
  const inventory = inventoryReport(ctx, { asOf }) as Record<string, any>
  const invTotals = inventory.totals ?? {}
  const allStock = stockSnapshot(ctx, asOf, { window: 'all' })
  const all = allStock.totals as Record<string, number>
  const filteredTotals = stock.totals as Record<string, number>
  const checks: Array<Record<string, any>> = []
  const check = (key: string, label: string, reportValuePaise: number, sourceValuePaise: number, basis: string) =>
    checks.push({ key, label, reportValuePaise, sourceValuePaise, differencePaise: reportValuePaise - sourceValuePaise, reconciles: reportValuePaise === sourceValuePaise, basis })
  check('inventoryTotal', 'All-state stock cost = INV-05 inventory report cost value', all.totalCostValuePaise, num(invTotals.costValuePaise), 'Both sum stock_movements with business_date <= asOf once per lot at landed cost with per-lot half-up rounding.')
  check('atRiskPlusDisposed', 'At-risk stock + disposed stock = all-state stock cost', all.atRiskStockValuePaise + all.disposedValuePaise, all.totalCostValuePaise, 'At-risk excludes only the disposed state; disposed stock is shown separately so the total is not lost.')
  check('saleableState', 'Saleable state value = inventory report saleable value', all.saleableValuePaise, num(invTotals.saleableValuePaise), 'State saleable quantity × landed cost, per-lot rounded.')
  check('quarantinedState', 'Quarantined state value = inventory report quarantined value', all.quarantinedValuePaise, num(invTotals.quarantinedValuePaise), 'State quarantined quantity × landed cost, per-lot rounded (includes draft supplier returns and cold-chain quarantine).')
  check(
    'otherStates',
    'Blocked + claim + other on-hand + disposed = inventory report other value',
    all.blockedValuePaise + all.claimStateValuePaise + all.otherOnHandValuePaise + all.disposedValuePaise,
    num(invTotals.otherValuePaise),
    'Every non-saleable/non-quarantined state (returned claim state, expired/recalled blocked, reserved/in-transit, disposed); inventory report other = total − saleable − quarantined.',
  )
  check('lotsSum', 'Filtered exposure lots sum = at-risk stock total', stock.lots.reduce((s, lot) => s + lot.atRiskStockValuePaise, 0), filteredTotals.atRiskStockValuePaise, 'The lot table sums to the filtered total (window/supplier/rack/owner/product/bucket filters applied).')
  check('lotsCostSum', 'Filtered exposure lots total cost = lot total cost total', stock.lots.reduce((s, lot) => s + lot.totalCostValuePaise, 0), filteredTotals.totalCostValuePaise, 'Sum of per-lot all-state cost values equals the reported lot total cost.')
  const claimIds = claimSnap.claims.map((claim) => claim.returnId)
  const expectedFromReturns = claimIds.length
    ? num((db.prepare(`SELECT COALESCE(SUM(expected_value_paise),0) AS v FROM supplier_returns WHERE store_id = ? AND id IN (${claimIds.map(() => '?').join(',')})`).get(storeId, ...claimIds) as { v: number }).v)
    : 0
  check('claimExpectedFromReturns', 'Claim expected value = supplier_returns expected values (in scope)', recovery.expectedValuePaise as number, expectedFromReturns, 'Every in-scope dispatched claim uses the supplier return expected_value_paise header; no parallel expected value is invented.')
  const ledgerCreditPaise = claimIds.length
    ? num(
        (db
          .prepare(
            `SELECT COALESCE(SUM(-amount_paise),0) AS v FROM ledger_entries WHERE store_id = ? AND party_type = 'supplier' AND entry_type = 'credit_note' AND doc_type = 'supplier_return' AND doc_date <= ? AND doc_id IN (${claimIds.map(() => '?').join(',')})`,
          )
          .get(storeId, asOf, ...claimIds) as { v: number }).v,
      )
    : 0
  check('ledgerCreditNotes', 'Realized credit notes = supplier ledger credit_note entries (doc_date <= asOf)', recovery.creditedPaise as number, ledgerCreditPaise, 'Each credit_note event writes one negative supplier ledger entry for the same amount and business date; the ledger is the financial source of truth.')
  check(
    'recoveryIdentity',
    'Expected = realized + unrealized + unrecoverable (and no over-settlement)',
    recovery.expectedValuePaise as number,
    (recovery.realizedRecoveryPaise as number) + (recovery.unrealizedRecoveryPaise as number) + (recovery.unrecoverableValuePaise as number),
    'Recovery reconciliation: realized = credits + replacements; unrealized = expected − rejected value − credits/replacements − write-offs (floored at 0); unrecoverable is the residual (rejected value / write-offs) floored at 0. Over-settlement = max(0, rejected value + realized + written-off − expected) (architect ruling; only possible via legacy/direct rows) is exposed as overSettlementValuePaise and fails this check even when the equation residual is 0.',
  )
  const recoveryIdentityCheck = checks[checks.length - 1]
  recoveryIdentityCheck.overSettlementValuePaise = recovery.overSettlementValuePaise
  recoveryIdentityCheck.reconciles = recoveryIdentityCheck.differencePaise === 0 && recovery.overSettlementValuePaise === 0
  const reconciles = checks.every((item) => item.reconciles)
  const reconciliation = {
    asOf,
    scope: 'Inventory checks are unfiltered at asOf (the INV-05 report has no window/owner filters); the lot-sum checks use the filtered report scope.',
    checks,
    reconciles,
    inventoryReport: { costValuePaise: num(invTotals.costValuePaise), saleableValuePaise: num(invTotals.saleableValuePaise), quarantinedValuePaise: num(invTotals.quarantinedValuePaise), otherValuePaise: num(invTotals.otherValuePaise) },
    stockStatesUnfiltered: {
      totalCostValuePaise: all.totalCostValuePaise,
      atRiskStockValuePaise: all.atRiskStockValuePaise,
      disposedValuePaise: all.disposedValuePaise,
      saleableValuePaise: all.saleableValuePaise,
      quarantinedValuePaise: all.quarantinedValuePaise,
      blockedValuePaise: all.blockedValuePaise,
      claimStateValuePaise: all.claimStateValuePaise,
      otherOnHandValuePaise: all.otherOnHandValuePaise,
    },
  }

  /* ---- alerts ---- */
  const expiredLots = stock.lots.filter((lot) => lot.expired)
  const deadlinePassedLots = stock.lots.filter((lot) => lot.deadlinePassed)
  const unassignedLots = stock.lots.filter((lot) => lot.ownerUserId === null)
  const overdueClaimValue = recovery.overdueUnrealizedPaise as number
  const alerts = {
    overdueClaims: { count: claimSnap.overdueClaims.length, valuePaise: overdueClaimValue },
    expiredStock: { count: expiredLots.length, valuePaise: stock.totals.expiredValuePaise },
    expiringSoon: { count: stock.totals.expiringSoonLotCount, valuePaise: stock.totals.expiringSoonValuePaise },
    returnDeadlinePassed: { count: deadlinePassedLots.length, valuePaise: stock.totals.deadlinePassedValuePaise },
    termsUnknown: { count: stock.lots.filter((lot) => lot.termUnknown).length, valuePaise: stock.totals.termsUnknownValuePaise },
    unassigned: { count: unassignedLots.length, valuePaise: stock.totals.unassignedValuePaise },
    overdueTasks: { count: overdueOpenTasks.length },
    openTasks: { count: allOpenTasks.length },
    items: [] as Array<Record<string, any>>,
  }
  if (alerts.overdueClaims.count > 0) {
    alerts.items.push({ kind: 'overdue_claims', severity: 'critical', title: `${alerts.overdueClaims.count} overdue unresolved claim${alerts.overdueClaims.count === 1 ? '' : 's'}`, detail: `Unresolved supplier recovery older than ${overdueAfterDays} days: ${overdueClaimValue} paise.`, count: alerts.overdueClaims.count, valuePaise: overdueClaimValue })
  }
  if (alerts.expiredStock.count > 0) {
    alerts.items.push({ kind: 'expired_stock', severity: 'critical', title: `${alerts.expiredStock.count} lot${alerts.expiredStock.count === 1 ? '' : 's'} past expiry`, detail: `At-risk cost of expired stock (including claim state): ${alerts.expiredStock.valuePaise} paise.`, count: alerts.expiredStock.count, valuePaise: alerts.expiredStock.valuePaise })
  }
  if (alerts.returnDeadlinePassed.count > 0) {
    alerts.items.push({ kind: 'return_deadline_passed', severity: 'warning', title: `${alerts.returnDeadlinePassed.count} lot${alerts.returnDeadlinePassed.count === 1 ? '' : 's'} past the supplier return deadline`, detail: `At-risk cost without an open supplier return window: ${alerts.returnDeadlinePassed.valuePaise} paise.`, count: alerts.returnDeadlinePassed.count, valuePaise: alerts.returnDeadlinePassed.valuePaise })
  }
  if (alerts.unassigned.count > 0) {
    alerts.items.push({ kind: 'unassigned', severity: 'warning', title: `${alerts.unassigned.count} at-risk lot${alerts.unassigned.count === 1 ? '' : 's'} unassigned`, detail: `No open staff follow-up task: ${alerts.unassigned.valuePaise} paise at risk.`, count: alerts.unassigned.count, valuePaise: alerts.unassigned.valuePaise })
  }
  if (alerts.overdueTasks.count > 0) {
    alerts.items.push({ kind: 'overdue_tasks', severity: 'warning', title: `${alerts.overdueTasks.count} follow-up task${alerts.overdueTasks.count === 1 ? '' : 's'} past due`, detail: 'Open staff tasks whose due date is before the as-of date.', count: alerts.overdueTasks.count, valuePaise: 0 })
  }
  if (alerts.termsUnknown.count > 0) {
    alerts.items.push({ kind: 'terms_unknown', severity: 'info', title: `${alerts.termsUnknown.count} lot${alerts.termsUnknown.count === 1 ? '' : 's'} with unverified supplier return terms`, detail: 'No recoverable value is assumed until return terms are verified.', count: alerts.termsUnknown.count, valuePaise: alerts.termsUnknown.valuePaise })
  }

  /* ---- weekly exposure trend snapshots (same filters, asOf-anchored, reproducible) ---- */
  const trends: Array<Record<string, any>> = []
  if (!options.skipTrends) {
    for (let i = trendPoints - 1; i >= 0; i -= 1) {
      const pointDate = addDays(asOf, -i * 7)
      const pointStock = stockSnapshot(ctx, pointDate, stockFilters)
      const pointClaims = claimSnapshot(ctx, pointDate, overdueAfterDays, { supplierId, productId, rack, ownerId })
      const pr = pointClaims.recovery as Record<string, any>
      trends.push({
        date: pointDate,
        atRiskStockValuePaise: pointStock.totals.atRiskStockValuePaise,
        expiredValuePaise: pointStock.totals.expiredValuePaise,
        quarantinedBlockedValuePaise: pointStock.totals.quarantinedValuePaise + pointStock.totals.blockedValuePaise,
        claimStateValuePaise: pointStock.totals.claimStateValuePaise,
        claimExpectedValuePaise: pr.expectedValuePaise,
        claimRealizedRecoveryPaise: pr.realizedRecoveryPaise,
        claimUnrealizedRecoveryPaise: pr.unrealizedRecoveryPaise,
        overdueUnrealizedPaise: pr.overdueUnrealizedPaise,
      })
    }
  }

  const filterOptions = {
    suppliers: db.prepare('SELECT id, name FROM suppliers WHERE store_id = ? ORDER BY name COLLATE NOCASE').all(storeId) as Array<{ id: string; name: string }>,
    racks: (db
      .prepare("SELECT DISTINCT COALESCE(NULLIF(l.rack, ''), NULLIF(p.default_rack, ''), 'Unassigned') AS rack FROM lots l JOIN products p ON p.id = l.product_id WHERE l.store_id = ? ORDER BY rack COLLATE NOCASE")
      .all(storeId) as Array<{ rack: string }>).map((row) => row.rack),
    owners: [{ id: 'unassigned', name: 'Unassigned' }, ...listExpiryAssignees(db, storeId).map((user) => ({ id: user.id, name: user.displayName }))],
    windows: [...EXPOSURE_WINDOWS],
    expiryBuckets: [...EXPIRY_BUCKET_KEYS],
  }

  const definitions: Record<string, string> = {
    asOf: 'Reporting cut-off date. Stock exposure sums stock_movements with business_date <= asOf (INV-05 rule). Claims include supplier returns dispatched on/before asOf and only supplier_return_events whose persisted business_date <= asOf; the status is re-derived from those events.',
    atRiskStockValuePaise: 'At-risk stock cost at landed cost = total cost of all on-hand states except disposed (saleable + reserved + quarantined + expired + recalled + returned + in_transit). Returned units are the claim state. Disposed stock is excluded and reported separately.',
    totalCostValuePaise: 'All-state lot cost at asOf = per-lot round_half_up(landed_cost_micros × total_qty / 1,000,000); equals the INV-05 inventory report cost value when unfiltered.',
    saleableValuePaise: 'State saleable quantity × landed cost (per lot, half-up).',
    quarantinedValuePaise: 'State quarantined quantity × landed cost; includes draft supplier returns and cold-chain quarantine holds.',
    blockedValuePaise: 'Expired + recalled stock state value (blocked at the store).',
    claimStateValuePaise: 'State returned quantity × landed cost — stock dispatched to the supplier under a claim (EXP-02/EXP-03). This is a stock-cost view; the claim expected value is reported separately and is not added to stock exposure.',
    otherOnHandValuePaise: 'At-risk value not in saleable/quarantined/blocked/claim columns: reserved + in-transit + any per-state rounding residual (derived so the at-risk breakdown adds up).',
    disposedValuePaise: 'State disposed value; excluded from at-risk stock and shown so atRisk + disposed = all-state cost.',
    expiredValuePaise: 'At-risk stock value for lots whose expiry_date is before asOf (regardless of whether the stock state has been moved to expired).',
    returnWindowOpenValuePaise: 'At-risk stock value on lots whose supplier return terms are verified and asOf <= returnDeadline (expiry_date − supplier.return_window_days).',
    deadlineStatus: 'open = verified supplier terms and deadline not passed; passed = verified but asOf > returnDeadline; unknown = supplier terms unverified / no supplier (no recoverable value is assumed).',
    returnDeadline: 'expiry_date − supplier.return_window_days, only when supplier return terms are verified.',
    expiryBucket: 'Days to expiry: expired (<0), <=30, <=60, <=90, >90. The window filter keeps lots with daysToExpiry <= window (expired always included); all disables the window cap. window and expiryBucket filter STOCK rows only (claims are not expiry-window-filtered).',
    owner: 'Latest OPEN expiry_followup_tasks row for the lot (or the claim-specific task first for a claim). Unassigned = no open task. Closing/reopening/reassigning a task changes ownership immediately.',
    expectedValuePaise: 'Supplier return expected_value_paise header (what the supplier is expected to credit/replace for the dispatched quantity).',
    acceptedValuePaise: 'Proportional value of accepted quantity: round_half_up(expected × acceptedQty / qtyBase). Until accepted/rejected quantity is recorded it is 0 and the full expected value is claimable (pending review).',
    rejectedValuePaise: 'Proportional value of rejected quantity: round_half_up(expected × rejectedQty / qtyBase); not recoverable.',
    claimableValuePaise: 'Accepted value once accepted/rejected quantity is recorded, otherwise the full expected value (pending review).',
    realizedRecoveryPaise: 'Actual recovered value = credit_note amounts + replacement value (replacement qty × expected / qtyBase, half-up). Write-offs are not recovery.',
    unrealizedRecoveryPaise: 'Recoverable amount still outstanding at asOf = max(0, expected − rejected value − credits/replacements − write-offs). Pending-review value is included until rejected. This is the “overdue unresolved” base.',
    unrecoverableValuePaise: 'Expected value not realized and not still recoverable: expected − realized − unrealized, floored at 0 (never negative). Identity: expected = realized + unrealized + unrecoverable. Over-settlement is exposed separately as overSettlementValuePaise and fails the identity/recovery check even when the equation residual is 0.',
    overSettlementValuePaise: 'max(0, rejectedValuePaise + realizedRecoveryPaise + writtenOffPaise − expectedValuePaise), per architect ruling. Service writes prevent over-settlement; this is only possible for legacy/direct rows (e.g. accepted 10/rejected 10 with a credit above accepted value, or all-rejected plus a credit) and makes recovery.identity.reconciles and the recoveryIdentity check false so the excess is never silently absorbed in unrecoverable.',
    outstandingClaimPaise: 'The supplier-return header convention expected − settled (credits + replacements + write-offs); includes rejected value and is not the overdue basis. Prefer unrealizedRecoveryPaise for collectible exposure.',
    recoveryRateBp: 'Realized recovery ÷ claimable value at asOf, basis points, half-up (null when claimable = 0).',
    approvedRecoveryRateBp: 'Realized recovery ÷ accepted value (approved claims), basis points, half-up (null when nothing accepted).',
    claimAgeDays: 'Calendar days from the dispatch business date (stock movement business_date for supplier_return_dispatch) to asOf; floored at 0. Legacy rows without the dispatch movement fall back to the UTC dispatched_at date (documented caveat).',
    overdueAfterDays: 'A claim with unrealizedRecoveryPaise > 0 and claimAgeDays > overdueAfterDays is overdue unresolved. Default 30.',
    claimAgingBuckets: 'Unresolved claims (unrealized > 0) by age: current (<= overdueAfterDays), overdue 1–30, overdue 31–60, overdue 61+ days beyond the threshold.',
    creditNoteReconciliation: 'Realized credit notes must equal supplier ledger credit_note entries (doc_type supplier_return, doc_date <= asOf) for the same returns; each credit_note event writes one ledger entry for the same amount/date.',
    replacementRecovery: 'Replacement events are valued by the same proportional formula; a replacement receipt is a separate purchase lot counted once in stock exposure by its own state. Realized replacement value is a flow metric and is not added to stock exposure, so recovered inventory is not double-counted.',
    trend: 'Weekly snapshots ending at asOf (asOf − 7×n … asOf) recomputed with the same filters and asOf rules. Current owner tasks are used for the owner filter in every historic point.',
    reconciliation: 'Checks compare the report with the INV-05 inventory report (unfiltered at asOf), supplier return expected values, supplier ledger credit notes and the recovery identity. Any difference is shown.',
  }

  const limitations = [
    'POC reporting view over local ledgers; no statutory valuation, FX or write-back of accounting entries.',
    'Stock is valued at landed cost with per-lot half-up rounding (same as INV-05); components are rounded per state so a ±1 paise per-lot residual is grouped under otherOnHandValuePaise.',
    'At-risk stock includes saleable, quarantined/blocked and returned claim-state stock; disposed stock is excluded. Claim expected values are a separate claim view and are never added to stock cost — do not sum atRiskStockValuePaise and unrealizedRecoveryPaise as one asset.',
    'Only supplier_return_events (credit_note, replacement, write_off, accepted, rejected) settle claims; supplier acknowledgements are informational. Replacement receipts are counted in stock through their own purchase lot, not as recovered stock again.',
    'Claim age is measured from the dispatch business date to asOf; there is no separate contractual due date — overdue uses the configurable overdueAfterDays threshold. Historic asOf snapshots re-derive status from events dated on/before asOf; they do not reconstruct historic owner assignments (current open tasks are used).',
    'window and expiryBucket filter stock exposure rows only (they do not filter claims). supplierId, productId, rack and ownerId apply to both stock and claim rows (claim rack/owner are derived from its lot/task). Claim expected/realized aggregation is over the in-scope claims only. Inventory checks are intentionally unfiltered to compare with the unfiltered INV-05 report; lot-sum checks cover the filtered scope.',
  ]

  return {
    report: REPORT_KEY,
    generatedAt: ctx.now().toISOString(),
    asOf,
    businessDate: businessDateValue,
    window,
    overdueAfterDays,
    store: storeInfo(db, storeId),
    filters: {
      asOf,
      window,
      supplierId: supplierId ?? null,
      rack: rack ?? null,
      ownerId: ownerId ?? null,
      productId: productId ?? null,
      expiryBucket: expiryBucket ?? null,
      overdueAfterDays,
    },
    filterOptions,
    definitions,
    limitations,
    totals: stock.totals,
    buckets: stock.buckets,
    deadlineBuckets: stock.deadlineBuckets,
    bySupplier,
    byRack,
    byOwner,
    lots: stock.lots,
    claims: claimSnap.claims,
    overdueClaims: claimSnap.overdueClaims,
    claimAging: claimSnap.claimAging,
    recovery,
    reconciliation,
    alerts,
    trends,
    assignees: listExpiryAssignees(db, storeId),
    followups: {
      openCount: allOpenTasks.length,
      overdueCount: overdueOpenTasks.length,
      openByOwner: [...ownerTaskStats.entries()].map(([userId, stats]) => ({ userId, userName: owners.get(userId) ?? userId, open: stats.open, overdue: stats.overdue })),
    },
  }
}

export const EXPOSURE_LOT_CSV_COLUMNS = [
  'lotId', 'productId', 'skuCode', 'productName', 'batchNo', 'expiryDate', 'daysToExpiry', 'bucket',
  'supplierId', 'supplierName', 'rack', 'ownerUserId', 'ownerName', 'taskDueDate', 'openTaskCount',
  'qtySaleable', 'qtyReserved', 'qtyQuarantined', 'qtyExpired', 'qtyRecalled', 'qtyReturned', 'qtyInTransit', 'qtyDisposed',
  'atRiskQtyBase', 'totalCostValuePaise', 'atRiskStockValuePaise', 'saleableValuePaise', 'quarantinedValuePaise',
  'blockedValuePaise', 'claimStateValuePaise', 'otherOnHandValuePaise', 'disposedValuePaise', 'expiredValuePaise',
  'returnWindowOpenValuePaise', 'deadlinePassedValuePaise', 'termsUnknownValuePaise', 'returnDeadline', 'daysToReturnDeadline',
  'returnEligible', 'termUnknown', 'deadlineStatus',
] as const

export const EXPOSURE_CLAIM_CSV_COLUMNS = [
  'returnId', 'returnNo', 'supplierId', 'supplierName', 'lotId', 'skuCode', 'productName', 'batchNo', 'expiryDate', 'rack',
  'ownerUserId', 'ownerName', 'dispatchedDate', 'claimAgeDays', 'agingBucket', 'overdue', 'status',
  'qtyBase', 'acceptedQty', 'rejectedQty', 'pendingQty', 'expectedValuePaise', 'acceptedValuePaise', 'rejectedValuePaise',
  'pendingValuePaise', 'claimableValuePaise', 'creditedPaise', 'replacementQty', 'replacementValuePaise', 'writtenOffPaise',
  'realizedRecoveryPaise', 'unrealizedRecoveryPaise', 'unrecoverableValuePaise', 'overSettlementPaise', 'outstandingClaimPaise',
  'recoveryRateBp', 'approvedRecoveryRateBp', 'eventCount',
] as const

function lotCsvRows(lots: ExpiryExposureLot[], totals?: Record<string, number>, overdueAfterDays = 30): Array<Record<string, any>> {
  const rows: Array<Record<string, any>> = lots.map((lot) => ({
    lotId: lot.lotId,
    productId: lot.productId,
    skuCode: lot.skuCode,
    productName: lot.productName,
    batchNo: lot.batchNo,
    expiryDate: lot.expiryDate,
    daysToExpiry: lot.daysToExpiry,
    bucket: lot.bucket,
    supplierId: lot.supplierId ?? '',
    supplierName: lot.supplierName ?? '',
    rack: lot.rack,
    ownerUserId: lot.ownerUserId ?? '',
    ownerName: lot.ownerName,
    taskDueDate: lot.taskDueDate ?? '',
    openTaskCount: lot.openTaskCount,
    qtySaleable: lot.states.saleable,
    qtyReserved: lot.states.reserved,
    qtyQuarantined: lot.states.quarantined,
    qtyExpired: lot.states.expired,
    qtyRecalled: lot.states.recalled,
    qtyReturned: lot.states.returned,
    qtyInTransit: lot.states.in_transit,
    qtyDisposed: lot.states.disposed,
    atRiskQtyBase: lot.atRiskQtyBase,
    totalCostValuePaise: lot.totalCostValuePaise,
    atRiskStockValuePaise: lot.atRiskStockValuePaise,
    saleableValuePaise: lot.saleableValuePaise,
    quarantinedValuePaise: lot.quarantinedValuePaise,
    blockedValuePaise: lot.blockedValuePaise,
    claimStateValuePaise: lot.claimStateValuePaise,
    otherOnHandValuePaise: lot.otherOnHandValuePaise,
    disposedValuePaise: lot.disposedValuePaise,
    expiredValuePaise: lot.expiredValuePaise,
    returnWindowOpenValuePaise: lot.returnWindowOpenValuePaise,
    deadlinePassedValuePaise: lot.deadlinePassedValuePaise,
    termsUnknownValuePaise: lot.termsUnknownValuePaise,
    returnDeadline: lot.returnDeadline ?? '',
    daysToReturnDeadline: lot.daysToReturnDeadline ?? '',
    returnEligible: lot.returnEligible,
    termUnknown: lot.termUnknown,
    deadlineStatus: lot.deadlineStatus,
  }))
  if (totals) {
    rows.push({
      lotId: 'TOTAL',
      productId: '',
      skuCode: '',
      productName: '',
      batchNo: '',
      expiryDate: '',
      daysToExpiry: '',
      bucket: '',
      supplierId: '',
      supplierName: '',
      rack: '',
      ownerUserId: '',
      ownerName: '',
      taskDueDate: '',
      openTaskCount: totals.openTaskCount,
      qtySaleable: lots.reduce((s, l) => s + l.states.saleable, 0),
      qtyReserved: lots.reduce((s, l) => s + l.states.reserved, 0),
      qtyQuarantined: lots.reduce((s, l) => s + l.states.quarantined, 0),
      qtyExpired: lots.reduce((s, l) => s + l.states.expired, 0),
      qtyRecalled: lots.reduce((s, l) => s + l.states.recalled, 0),
      qtyReturned: lots.reduce((s, l) => s + l.states.returned, 0),
      qtyInTransit: lots.reduce((s, l) => s + l.states.in_transit, 0),
      qtyDisposed: lots.reduce((s, l) => s + l.states.disposed, 0),
      atRiskQtyBase: totals.atRiskQtyBase,
      totalCostValuePaise: totals.totalCostValuePaise,
      atRiskStockValuePaise: totals.atRiskStockValuePaise,
      saleableValuePaise: totals.saleableValuePaise,
      quarantinedValuePaise: totals.quarantinedValuePaise,
      blockedValuePaise: totals.blockedValuePaise,
      claimStateValuePaise: totals.claimStateValuePaise,
      otherOnHandValuePaise: totals.otherOnHandValuePaise,
      disposedValuePaise: totals.disposedValuePaise,
      expiredValuePaise: totals.expiredValuePaise,
      returnWindowOpenValuePaise: totals.returnWindowOpenValuePaise,
      deadlinePassedValuePaise: totals.deadlinePassedValuePaise,
      termsUnknownValuePaise: totals.termsUnknownValuePaise,
      returnDeadline: '',
      daysToReturnDeadline: '',
      returnEligible: '',
      termUnknown: '',
      deadlineStatus: '',
    } as Record<string, any>)
  }
  void overdueAfterDays
  return rows
}

function claimCsvRows(claims: ExpiryExposureClaim[], recovery?: Record<string, any>): Array<Record<string, any>> {
  const rows: Array<Record<string, any>> = claims.map((claim) => ({
    returnId: claim.returnId,
    returnNo: claim.returnNo,
    supplierId: claim.supplierId,
    supplierName: claim.supplierName,
    lotId: claim.lotId,
    skuCode: claim.skuCode,
    productName: claim.productName,
    batchNo: claim.batchNo,
    expiryDate: claim.expiryDate,
    rack: claim.rack,
    ownerUserId: claim.ownerUserId ?? '',
    ownerName: claim.ownerName,
    dispatchedDate: claim.dispatchedDate,
    claimAgeDays: claim.claimAgeDays,
    agingBucket: claim.agingBucket,
    overdue: claim.overdue,
    status: claim.status,
    qtyBase: claim.qtyBase,
    acceptedQty: claim.acceptedQty,
    rejectedQty: claim.rejectedQty,
    pendingQty: claim.pendingQty,
    expectedValuePaise: claim.expectedValuePaise,
    acceptedValuePaise: claim.acceptedValuePaise,
    rejectedValuePaise: claim.rejectedValuePaise,
    pendingValuePaise: claim.pendingValuePaise,
    claimableValuePaise: claim.claimableValuePaise,
    creditedPaise: claim.creditedPaise,
    replacementQty: claim.replacementQty,
    replacementValuePaise: claim.replacementValuePaise,
    writtenOffPaise: claim.writtenOffPaise,
    realizedRecoveryPaise: claim.realizedRecoveryPaise,
    unrealizedRecoveryPaise: claim.unrealizedRecoveryPaise,
    unrecoverableValuePaise: claim.unrecoverableValuePaise,
    overSettlementPaise: claim.overSettlementPaise,
    outstandingClaimPaise: claim.outstandingClaimPaise,
    recoveryRateBp: claim.recoveryRateBp ?? '',
    approvedRecoveryRateBp: claim.approvedRecoveryRateBp ?? '',
    eventCount: claim.eventCount,
  }))
  if (recovery) {
    rows.push({
      returnId: 'TOTAL',
      returnNo: 'TOTAL',
      supplierId: '',
      supplierName: '',
      lotId: '',
      skuCode: '',
      productName: '',
      batchNo: '',
      expiryDate: '',
      rack: '',
      ownerUserId: '',
      ownerName: '',
      dispatchedDate: '',
      claimAgeDays: '',
      agingBucket: '',
      overdue: '',
      status: '',
      qtyBase: claims.reduce((s, c) => s + c.qtyBase, 0),
      acceptedQty: claims.reduce((s, c) => s + c.acceptedQty, 0),
      rejectedQty: claims.reduce((s, c) => s + c.rejectedQty, 0),
      pendingQty: claims.reduce((s, c) => s + c.pendingQty, 0),
      expectedValuePaise: recovery.expectedValuePaise,
      acceptedValuePaise: recovery.acceptedValuePaise,
      rejectedValuePaise: recovery.rejectedValuePaise,
      pendingValuePaise: recovery.pendingValuePaise,
      claimableValuePaise: recovery.claimableValuePaise,
      creditedPaise: recovery.creditedPaise,
      replacementQty: recovery.replacementQty,
      replacementValuePaise: recovery.replacementValuePaise,
      writtenOffPaise: recovery.writtenOffPaise,
      realizedRecoveryPaise: recovery.realizedRecoveryPaise,
      unrealizedRecoveryPaise: recovery.unrealizedRecoveryPaise,
      unrecoverableValuePaise: recovery.unrecoverableValuePaise,
      overSettlementPaise: recovery.overSettlementValuePaise,
      outstandingClaimPaise: recovery.outstandingClaimPaise,
      recoveryRateBp: recovery.recoveryRateBp ?? '',
      approvedRecoveryRateBp: recovery.approvedRecoveryRateBp ?? '',
      eventCount: claims.reduce((s, c) => s + c.eventCount, 0),
    } as Record<string, any>)
  }
  return rows
}

function xlsxSafeRows(rows: Array<Record<string, any>>): Array<Record<string, any>> {
  return rows.map((row) =>
    Object.fromEntries(
      Object.entries(row).map(([key, value]) => [key, typeof value === 'string' && (/^\s*[=+\-@]/.test(value) || /^[\t\r]/.test(value)) ? `'${value}` : value]),
    ),
  )
}

function auditExpiryExport(ctx: ServiceContext, format: string, view: string, rowCount: number, core: Record<string, any>): void {
  withImmediate(ctx.db, () => {
    writeAudit(ctx.db, {
      storeId: ctx.actor.storeId,
      actorUserId: ctx.actor.userId,
      action: 'report.exported',
      entityType: 'report',
      entityId: `expiry-exposure:${format}:${view}`,
      metadata: {
        report: REPORT_KEY,
        format,
        view,
        rowCount,
        asOf: core.asOf,
        window: core.window,
        overdueAfterDays: core.overdueAfterDays,
        filters: core.filters,
        atRiskStockValuePaise: core.totals?.atRiskStockValuePaise,
        realizedRecoveryPaise: core.recovery?.realizedRecoveryPaise,
      },
      now: ctx.now(),
    })
  })
}

function buildXlsx(core: Record<string, any>, lotsRows: Array<Record<string, any>>, claimsRows: Array<Record<string, any>>): Buffer {
  const wb = XLSX.utils.book_new()
  const add = (name: string, rows: Array<Record<string, any>>) => XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(xlsxSafeRows(rows)), name)
  add('About', [
    { field: 'Report', value: 'EXP-05 — expiry exposure, aging and realized recovery' },
    { field: 'As of', value: core.asOf },
    { field: 'Business date', value: core.businessDate },
    { field: 'Exposure window', value: core.window },
    { field: 'Overdue after days', value: core.overdueAfterDays },
    { field: 'Filters', value: JSON.stringify(core.filters) },
    { field: 'Generated at', value: core.generatedAt },
    { field: 'Store', value: core.store?.name ?? '' },
    { field: 'Reconciles', value: String(core.reconciliation?.reconciles ?? false) },
    { field: 'Note', value: 'Claim expected/recovery values are a separate claim view and are NOT added to stock exposure. Disposed stock is excluded from at-risk and shown separately.' },
  ])
  add('Definitions', Object.entries(core.definitions as Record<string, string>).map(([metric, definition]) => ({ metric, definition })))
  const t = core.totals as Record<string, number>
  const r = core.recovery as Record<string, any>
  add('Summary', [
    { metric: 'At-risk stock value (paise)', value: t.atRiskStockValuePaise },
    { metric: 'Total stock cost value (paise)', value: t.totalCostValuePaise },
    { metric: 'Saleable value (paise)', value: t.saleableValuePaise },
    { metric: 'Quarantined value (paise)', value: t.quarantinedValuePaise },
    { metric: 'Blocked (expired/recalled) value (paise)', value: t.blockedValuePaise },
    { metric: 'Claim-state stock value (paise)', value: t.claimStateValuePaise },
    { metric: 'Other on-hand value (paise)', value: t.otherOnHandValuePaise },
    { metric: 'Disposed value (paise, excluded)', value: t.disposedValuePaise },
    { metric: 'Expired at-risk value (paise)', value: t.expiredValuePaise },
    { metric: 'Return-window-open at-risk value (paise)', value: t.returnWindowOpenValuePaise },
    { metric: 'Return-deadline-passed at-risk value (paise)', value: t.deadlinePassedValuePaise },
    { metric: 'Terms-unknown at-risk value (paise)', value: t.termsUnknownValuePaise },
    { metric: 'At-risk lots', value: t.lotCount },
    { metric: 'Claims (dispatched as of)', value: r.claimCount },
    { metric: 'Overdue unresolved claims', value: r.overdueClaimCount },
    { metric: 'Claim expected value (paise)', value: r.expectedValuePaise },
    { metric: 'Claim realized recovery (paise)', value: r.realizedRecoveryPaise },
    { metric: 'Claim unrealized recovery (paise)', value: r.unrealizedRecoveryPaise },
    { metric: 'Overdue unrealized recovery (paise)', value: r.overdueUnrealizedPaise },
    { metric: 'Claim unrecoverable value (paise)', value: r.unrecoverableValuePaise },
    { metric: 'Claim over-settlement (paise; should be 0)', value: r.overSettlementValuePaise ?? 0 },
    { metric: 'Recovery rate (bp)', value: r.recoveryRateBp ?? '' },
    { metric: 'Approved recovery rate (bp)', value: r.approvedRecoveryRateBp ?? '' },
    { metric: 'Open follow-up tasks', value: core.alerts?.openTasks?.count ?? 0 },
    { metric: 'Overdue follow-up tasks', value: core.alerts?.overdueTasks?.count ?? 0 },
  ])
  add('ExposureByLot', lotsRows)
  add('Claims', claimsRows)
  add('Aging', [
    ...(core.claimAging as Array<Record<string, any>>).map((row) => ({ section: 'claim_aging', ...row })),
    ...(core.buckets as Array<Record<string, any>>).map((row) => ({ section: 'expiry_bucket', ...row })),
    ...(core.deadlineBuckets as Array<Record<string, any>>).map((row) => ({ section: 'return_deadline', ...row })),
  ])
  add('Groupings', [
    ...(core.bySupplier as Array<Record<string, any>>).map((row) => ({ dimension: 'supplier', ...row })),
    ...(core.byRack as Array<Record<string, any>>).map((row) => ({ dimension: 'rack', ...row })),
    ...(core.byOwner as Array<Record<string, any>>).map((row) => ({ dimension: 'owner', ...row })),
  ])
  add('Reconciliation', (core.reconciliation.checks as Array<Record<string, any>>).map((check) => ({ ...check })))
  add('Trends', (core.trends as Array<Record<string, any>>) ?? [])
  add('Alerts', (core.alerts.items as Array<Record<string, any>>).map((item) => ({ ...item })))
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer
}

export type ExpiryExposureExportResult =
  | CsvExportResult
  | { __xlsx: true; filename: string; buffer: Buffer; rowCount: number }

export function expiryExposureReport(ctx: ServiceContext, input: ExpiryExposureInput = {}): Record<string, any> | ExpiryExposureExportResult {
  assertPermission(ctx, 'report.inventory')
  const format = (input.format?.trim() || 'json').toLowerCase()
  if (!['json', 'csv', 'xlsx'].includes(format)) throw badRequest('VALIDATION_ERROR', 'format must be json, csv or xlsx')
  const view = (input.view?.trim() || 'lots').toLowerCase()
  if (!['lots', 'claims'].includes(view)) throw badRequest('VALIDATION_ERROR', 'view must be lots or claims')
  if (format !== 'json') assertPermission(ctx, 'report.export')
  const core = buildExposureReport(ctx, input, { skipTrends: format !== 'json' })
  if (format === 'json') return core
  if (format === 'csv') {
    if (view === 'claims') {
      const rows = claimCsvRows(core.claims as ExpiryExposureClaim[], core.recovery as Record<string, any>)
      const csv = toCsv([...EXPOSURE_CLAIM_CSV_COLUMNS], rows)
      auditExpiryExport(ctx, 'csv', 'claims', (core.claims as Array<unknown>).length, core)
      return { __csv: true, filename: `expiry-exposure-claims-${core.asOf}.csv`, csv, rowCount: (core.claims as Array<unknown>).length }
    }
    const rows = lotCsvRows(core.lots as ExpiryExposureLot[], core.totals as Record<string, number>, core.overdueAfterDays as number)
    const csv = toCsv([...EXPOSURE_LOT_CSV_COLUMNS], rows)
    auditExpiryExport(ctx, 'csv', 'lots', (core.lots as Array<unknown>).length, core)
    return { __csv: true, filename: `expiry-exposure-lots-${core.asOf}.csv`, csv, rowCount: (core.lots as Array<unknown>).length }
  }
  const lotsRows = lotCsvRows(core.lots as ExpiryExposureLot[], core.totals as Record<string, number>, core.overdueAfterDays as number)
  const claimsRows = claimCsvRows(core.claims as ExpiryExposureClaim[], core.recovery as Record<string, any>)
  const buffer = buildXlsx(core, lotsRows, claimsRows)
  const rowCount = lotsRows.length + claimsRows.length
  auditExpiryExport(ctx, 'xlsx', 'all', rowCount, core)
  return { __xlsx: true, filename: `expiry-exposure-${core.asOf}.xlsx`, buffer, rowCount }
}

/** Drill-down: one lot's as-of state, movements, supplier returns/claims and follow-up tasks. */
export function expiryExposureLotDetail(ctx: ServiceContext, lotId: string, input: { asOf?: string } = {}): Record<string, any> {
  assertPermission(ctx, 'report.inventory')
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const asOf = input.asOf?.trim() || businessDate(ctx)
  if (!isIsoDate(asOf)) throw badRequest('INVALID_DATE', 'asOf must be a real ISO date (YYYY-MM-DD)')
  const exists = db.prepare('SELECT id FROM lots WHERE id = ? AND store_id = ?').get(lotId, storeId)
  if (!exists) throw notFound('Lot')
  const stock = stockSnapshot(ctx, asOf, { window: 'all' })
  const lot = stock.lots.find((item) => item.lotId === lotId)
  if (!lot) throw notFound('At-risk lot at asOf')
  const movements = db
    .prepare(
      `SELECT id, type, state, qty_delta, source_type, source_id, reason, business_date, created_at, movement_group_id
       FROM stock_movements WHERE lot_id = ? AND store_id = ? AND business_date <= ? ORDER BY business_date ASC, created_at ASC, rowid ASC`,
    )
    .all(lotId, storeId, asOf) as Array<Record<string, any>>
  const claims = claimSnapshot(ctx, asOf, 30, { lotId }).claims
  const supplierReturns = db
    .prepare('SELECT id, return_no, status, qty_base, expected_value_paise, reason, created_at, dispatched_at FROM supplier_returns WHERE lot_id = ? AND store_id = ? ORDER BY created_at ASC, rowid ASC')
    .all(lotId, storeId) as Array<Record<string, any>>
  return {
    asOf,
    lot,
    movements: movements.map((m) => ({
      id: m.id,
      type: m.type,
      state: m.state,
      qtyDelta: num(m.qty_delta),
      sourceType: m.source_type,
      sourceId: m.source_id,
      reason: m.reason,
      businessDate: m.business_date,
      createdAt: m.created_at,
    })),
    supplierReturns: supplierReturns.map((row) => ({
      id: row.id,
      returnNo: row.return_no,
      status: row.status,
      qtyBase: num(row.qty_base),
      expectedValuePaise: num(row.expected_value_paise),
      reason: row.reason,
      createdAt: row.created_at,
      dispatchedAt: row.dispatched_at,
    })),
    claims,
    followups: loadExpiryFollowups(db, storeId, { lotId }),
  }
}

/** Drill-down: one claim's as-of settlement, events, ledger credits, dispatch movement and tasks. */
export function expiryExposureClaimDetail(ctx: ServiceContext, returnId: string, input: { asOf?: string; overdueAfterDays?: number } = {}): Record<string, any> {
  assertPermission(ctx, 'report.inventory')
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const asOf = input.asOf?.trim() || businessDate(ctx)
  if (!isIsoDate(asOf)) throw badRequest('INVALID_DATE', 'asOf must be a real ISO date (YYYY-MM-DD)')
  const overdueAfterDays = input.overdueAfterDays === undefined ? 30 : Number(input.overdueAfterDays)
  if (!Number.isInteger(overdueAfterDays) || overdueAfterDays < 0 || overdueAfterDays > 365) throw badRequest('INVALID_OVERDUE_AFTER_DAYS', 'overdueAfterDays must be an integer from 0 to 365')
  const row = db.prepare('SELECT id FROM supplier_returns WHERE id = ? AND store_id = ?').get(returnId, storeId)
  if (!row) throw notFound('Supplier return')
  const snap = claimSnapshot(ctx, asOf, overdueAfterDays, {})
  const claim = snap.claims.find((item) => item.returnId === returnId)
  if (!claim) throw notFound('Claim at asOf (not dispatched on or before this date)')
  const events = db
    .prepare("SELECT id, type, qty_base, amount_paise, reference, note, purchase_id, created_by, created_at, business_date FROM supplier_return_events WHERE return_id = ? AND COALESCE(business_date, substr(created_at, 1, 10)) <= ? ORDER BY created_at ASC, rowid ASC")
    .all(returnId, asOf) as Array<Record<string, any>>
  const ledgerEntries = db
    .prepare("SELECT id, entry_type, doc_type, doc_no, doc_date, amount_paise, description, created_at FROM ledger_entries WHERE store_id = ? AND party_type = 'supplier' AND doc_type = 'supplier_return' AND doc_id = ? AND doc_date <= ? ORDER BY doc_date ASC, rowid ASC")
    .all(storeId, returnId, asOf) as Array<Record<string, any>>
  const dispatchMovement = db
    .prepare("SELECT id, type, state, qty_delta, business_date, created_at FROM stock_movements WHERE store_id = ? AND source_type = 'supplier_return' AND source_id = ? AND type = 'supplier_return_dispatch' AND qty_delta > 0 AND business_date <= ? ORDER BY rowid ASC LIMIT 1")
    .get(storeId, returnId, asOf) as Record<string, any> | undefined
  return {
    asOf,
    overdueAfterDays,
    claim,
    events: events.map((event) => ({
      id: event.id,
      type: event.type,
      qtyBase: num(event.qty_base),
      amountPaise: num(event.amount_paise),
      reference: event.reference,
      note: event.note,
      purchaseId: event.purchase_id,
      businessDate: event.business_date ?? String(event.created_at).slice(0, 10),
      createdAt: event.created_at,
    })),
    ledgerEntries: ledgerEntries.map((entry) => ({
      id: entry.id,
      entryType: entry.entry_type,
      docType: entry.doc_type,
      docNo: entry.doc_no,
      docDate: entry.doc_date,
      amountPaise: num(entry.amount_paise),
      description: entry.description,
      createdAt: entry.created_at,
    })),
    dispatchMovement: dispatchMovement
      ? { id: dispatchMovement.id, type: dispatchMovement.type, state: dispatchMovement.state, qtyDelta: num(dispatchMovement.qty_delta), businessDate: dispatchMovement.business_date, createdAt: dispatchMovement.created_at }
      : null,
    followups: loadExpiryFollowups(db, storeId, { supplierReturnId: returnId }),
    slipUrl: `/api/supplier-returns/${returnId}/slip?format=html`,
  }
}
