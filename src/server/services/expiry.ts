/**
 * Expiry action queue (EXP-01) and supplier returns (EXP-02).
 *
 * The queue derives every quantity from the append-only stock ledger. Return
 * deadlines are only computed from supplier terms that have been verified;
 * unverified/unknown terms are surfaced as `termUnknown: true` with no assumed
 * recoverable value so the owner can review them.
 *
 * Supplier returns: creating a draft moves the selected quantity from saleable to
 * quarantined immediately (so it cannot be billed); dispatch moves the same
 * quantity from quarantined to the `returned` state. No supplier credit is
 * recorded until a credit-note event is recorded in `claims.ts`.
 */
import type { Db } from '../db'
import { newId } from '../db'
import type { ServiceContext } from '../context'
import { assertPermission, businessDate, nowIso } from '../context'
import { badRequest, conflict, notFound } from '../../shared/errors'
import { addDays, daysBetween } from '../../shared/dates'
import { divRound, formatPaise } from '../../shared/money'
import type { Permission } from '../../shared/permissions'
import { writeAudit } from '../audit'
import { getLot, stockStateBalance, moveStockState, type StockState } from './inventory-core'
import { allocateSequence, assertAnyPermission, csvRow } from './reorder'
import { getQuarantineHoldSummary, holdDetails, lotHasPendingExcursion, pendingExcursionIds } from './quarantine-holds'

export type ExpiryBucket = 'expired' | '<=30' | '<=60' | '<=90' | '>90'
export const EXPIRY_BUCKET_KEYS: readonly ExpiryBucket[] = ['expired', '<=30', '<=60', '<=90', '>90']

const EXPIRY_READ_PERMISSIONS: readonly Permission[] = ['expiry.read', 'inventory.read', 'report.inventory', 'report.export']
const EXPIRY_MANAGE_PERMISSION: Permission = 'expiry.manage'
const RETURN_DISPATCH_PERMISSION: Permission = 'claim.manage'

export function bucketForDays(daysToExpiry: number): ExpiryBucket {
  if (daysToExpiry < 0) return 'expired'
  if (daysToExpiry <= 30) return '<=30'
  if (daysToExpiry <= 60) return '<=60'
  if (daysToExpiry <= 90) return '<=90'
  return '>90'
}

/** Action priority for the expiry queue (1 = act first). */
export function expiryActionFor(input: {
  daysToExpiry: number
  termUnknown: boolean
  returnEligible: boolean
  daysToDeadline: number | null
}): { action: string; priority: number; reasons: string[] } {
  const reasons: string[] = []
  if (input.daysToExpiry < 0) {
    reasons.push('expired')
    if (input.termUnknown) reasons.push('return_terms_unverified')
    else if (input.returnEligible) reasons.push('return_window_still_open')
    else reasons.push('return_deadline_passed')
    return { action: 'expired', priority: 1, reasons }
  }
  if (input.termUnknown) {
    reasons.push('return_terms_unverified')
    return { action: 'review_terms', priority: 2, reasons }
  }
  if (input.returnEligible) {
    reasons.push('inside_return_window')
    if (input.daysToDeadline !== null && input.daysToDeadline <= 7) {
      reasons.push('return_deadline_soon')
      return { action: 'return_urgent', priority: 2, reasons }
    }
    return { action: 'return_due', priority: 3, reasons }
  }
  reasons.push('return_deadline_passed')
  return { action: 'deadline_passed', priority: 2, reasons }
}

export interface ExpiryQueueFilters {
  days?: '30' | '60' | '90' | 'all'
  supplierId?: string
  rack?: string
  productId?: string
  includeZero?: boolean
}

export interface ExpiryQueueItem {
  lotId: string
  productId: string
  productName: string
  skuCode: string
  batchNo: string
  expiryDate: string
  expiryPrecision: string
  daysToExpiry: number
  bucket: ExpiryBucket
  saleableQty: number
  quarantinedQty: number
  qtyBase: number
  rack: string
  supplierId: string | null
  supplierName: string | null
  returnWindowDays: number | null
  returnTermsVerified: boolean
  returnDeadline: string | null
  daysToReturnDeadline: number | null
  termUnknown: boolean
  returnEligible: boolean
  deadlinePassed: boolean
  landedCostMicros: number
  unitCostPaise: number
  valuePaise: number
  recoverableValuePaise: number
  action: string
  priority: number
  reasons: string[]
  /** Expired or actively recalled lots are never saleable; shown for queue-linked safety checks. */
  saleEligible: boolean
}

export interface ExpiryBucketSummary {
  key: ExpiryBucket
  lotCount: number
  qtyBase: number
  valuePaise: number
  recoverableValuePaise: number
}

export interface ExpiryQueueResponse {
  businessDate: string
  generatedAt: string
  days: '30' | '60' | '90' | 'all'
  filters: { days: string; supplierId: string | null; rack: string | null; productId: string | null }
  totals: { lotCount: number; qtyBase: number; valuePaise: number; recoverableValuePaise: number; termUnknownCount: number; expiredCount: number }
  buckets: ExpiryBucketSummary[]
  items: ExpiryQueueItem[]
}

interface ExpiryLotRow {
  id: string
  product_id: string
  supplier_id: string | null
  batch_no: string
  expiry_date: string
  expiry_precision: string
  pack_size_base: number
  rack: string | null
  landed_cost_micros: number
  product_name: string
  sku_code: string
  product_default_rack: string | null
  supplier_name: string | null
  return_window_days: number | null
  return_terms_verified: number | null
  supplier_active: number | null
  saleable_qty: number
  quarantined_qty: number
  active_recall_id: string | null
}

export function computeExpiryQueue(ctx: ServiceContext, filters: ExpiryQueueFilters = {}): ExpiryQueueResponse {
  assertAnyPermission(ctx, EXPIRY_READ_PERMISSIONS)
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const bd = businessDate(ctx)
  const days = filters.days ?? '90'
  if (!['30', '60', '90', 'all'].includes(days)) throw badRequest('INVALID_DAYS_FILTER', 'days must be 30, 60, 90 or all')
  const maxDays = days === 'all' ? null : Number(days)

  const where: string[] = ['l.store_id = ?']
  const params: unknown[] = [storeId]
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
      `SELECT l.id, l.product_id, l.supplier_id, l.batch_no, l.expiry_date, l.expiry_precision, l.pack_size_base, l.rack,
              l.landed_cost_micros, p.name AS product_name, p.sku_code AS sku_code, p.default_rack AS product_default_rack,
              s.name AS supplier_name, s.return_window_days AS return_window_days, s.return_terms_verified AS return_terms_verified,
              s.active AS supplier_active,
              COALESCE(SUM(CASE WHEN m.state = 'saleable' THEN m.qty_delta ELSE 0 END), 0) AS saleable_qty,
              COALESCE(SUM(CASE WHEN m.state = 'quarantined' THEN m.qty_delta ELSE 0 END), 0) AS quarantined_qty,
              (SELECT r.id FROM recalls r WHERE r.store_id = l.store_id AND r.product_id = l.product_id AND r.batch_no = l.batch_no AND r.status = 'active' LIMIT 1) AS active_recall_id
       FROM lots l
       JOIN products p ON p.id = l.product_id
       LEFT JOIN suppliers s ON s.id = l.supplier_id AND s.store_id = l.store_id
       LEFT JOIN stock_movements m ON m.lot_id = l.id
       WHERE ${where.join(' AND ')}
       GROUP BY l.id
       ORDER BY l.expiry_date ASC, p.name COLLATE NOCASE, l.batch_no, l.id`,
    )
    .all(...(params as never[])) as unknown as ExpiryLotRow[]

  const items: ExpiryQueueItem[] = []
  for (const row of rows) {
    const saleableQty = Math.max(0, Number(row.saleable_qty))
    const quarantinedQty = Math.max(0, Number(row.quarantined_qty))
    const qtyBase = saleableQty + quarantinedQty
    if (qtyBase <= 0 && !filters.includeZero) continue
    const daysToExpiry = daysBetween(bd, row.expiry_date)
    const bucket = bucketForDays(daysToExpiry)
    if (maxDays !== null && daysToExpiry > maxDays) continue
    const supplier = row.supplier_id && row.supplier_name ? { id: row.supplier_id, name: row.supplier_name } : null
    const verified = supplier !== null && Number(row.return_terms_verified ?? 0) === 1
    const termUnknown = !verified
    const windowDays = supplier ? Number(row.return_window_days ?? 0) : null
    const returnDeadline = verified && windowDays !== null ? addDays(row.expiry_date, -windowDays) : null
    const daysToReturnDeadline = returnDeadline ? daysBetween(bd, returnDeadline) : null
    const returnEligible = returnDeadline !== null && bd <= returnDeadline
    const deadlinePassed = returnDeadline !== null && !returnEligible
    const landedMicros = Number(row.landed_cost_micros)
    const valuePaise = divRound(BigInt(qtyBase) * BigInt(landedMicros), 1_000_000)
    // Unknown terms never assume recoverable credit. A passed deadline means supplier credit is not expected.
    const recoverableValuePaise = termUnknown || !returnEligible ? 0 : valuePaise
    const { action, priority, reasons } = expiryActionFor({ daysToExpiry, termUnknown, returnEligible, daysToDeadline: daysToReturnDeadline })
    items.push({
      lotId: row.id,
      productId: row.product_id,
      productName: row.product_name,
      skuCode: row.sku_code,
      batchNo: row.batch_no,
      expiryDate: row.expiry_date,
      expiryPrecision: row.expiry_precision,
      daysToExpiry,
      bucket,
      saleableQty,
      quarantinedQty,
      qtyBase,
      rack: row.rack || row.product_default_rack || 'Unassigned',
      supplierId: row.supplier_id,
      supplierName: row.supplier_name,
      returnWindowDays: windowDays,
      returnTermsVerified: verified,
      returnDeadline,
      daysToReturnDeadline,
      termUnknown,
      returnEligible,
      deadlinePassed,
      landedCostMicros: landedMicros,
      unitCostPaise: divRound(landedMicros, 1_000_000),
      valuePaise,
      recoverableValuePaise,
      action,
      priority,
      reasons,
      saleEligible: saleableQty > 0 && daysToExpiry >= 0 && !row.active_recall_id,
    })
  }
  items.sort((a, b) => a.priority - b.priority || a.daysToExpiry - b.daysToExpiry || a.productName.localeCompare(b.productName) || a.batchNo.localeCompare(b.batchNo))

  const buckets: ExpiryBucketSummary[] = EXPIRY_BUCKET_KEYS.map((key) => {
    const bucketItems = items.filter((i) => i.bucket === key)
    return {
      key,
      lotCount: bucketItems.length,
      qtyBase: bucketItems.reduce((s, i) => s + i.qtyBase, 0),
      valuePaise: bucketItems.reduce((s, i) => s + i.valuePaise, 0),
      recoverableValuePaise: bucketItems.reduce((s, i) => s + i.recoverableValuePaise, 0),
    }
  })
  return {
    businessDate: bd,
    generatedAt: nowIso(ctx),
    days,
    filters: { days, supplierId: filters.supplierId ?? null, rack: filters.rack ?? null, productId: filters.productId ?? null },
    totals: {
      lotCount: items.length,
      qtyBase: items.reduce((s, i) => s + i.qtyBase, 0),
      valuePaise: items.reduce((s, i) => s + i.valuePaise, 0),
      recoverableValuePaise: items.reduce((s, i) => s + i.recoverableValuePaise, 0),
      termUnknownCount: items.filter((i) => i.termUnknown).length,
      expiredCount: items.filter((i) => i.bucket === 'expired').length,
    },
    buckets,
    items,
  }
}

export function exportExpiryQueueCsv(queue: ExpiryQueueResponse): string {
  const header = [
    'lotId',
    'skuCode',
    'productName',
    'batchNo',
    'expiryDate',
    'expiryPrecision',
    'daysToExpiry',
    'bucket',
    'saleableQty',
    'quarantinedQty',
    'qtyBase',
    'rack',
    'supplier',
    'returnWindowDays',
    'returnDeadline',
    'termUnknown',
    'valuePaise',
    'recoverableValuePaise',
    'action',
    'priority',
  ]
  const rows = queue.items.map((i) =>
    csvRow([
      i.lotId,
      i.skuCode,
      i.productName,
      i.batchNo,
      i.expiryDate,
      i.expiryPrecision,
      i.daysToExpiry,
      i.bucket,
      i.saleableQty,
      i.quarantinedQty,
      i.qtyBase,
      i.rack,
      i.supplierName ?? '',
      i.returnWindowDays ?? '',
      i.returnDeadline ?? '',
      i.termUnknown ? 'yes' : 'no',
      i.valuePaise,
      i.recoverableValuePaise,
      i.action,
      i.priority,
    ]),
  )
  return [csvRow(header), ...rows].join('\r\n') + '\r\n'
}

// ---------------------------------------------------------------------------
// Supplier returns (EXP-02)
// ---------------------------------------------------------------------------

export type SupplierReturnStatus = 'draft' | 'dispatched' | 'partially_settled' | 'settled' | 'rejected' | 'cancelled'

export interface SupplierReturnRow {
  id: string
  store_id: string
  return_no: string
  supplier_id: string
  purchase_id: string
  purchase_line_id: string | null
  lot_id: string
  product_id: string
  qty_base: number
  expected_value_paise: number
  reason: string
  status: SupplierReturnStatus
  notes: string | null
  created_by: string
  created_at: string
  dispatched_at: string | null
  dispatched_by: string | null
  /** INV-08: qty of this return sourced from the excursion supplier_return disposition hold. */
  excursion_hold_qty?: number
}

export interface SupplierReturnEventRow {
  id: string
  return_id: string
  type: 'acknowledged' | 'accepted' | 'rejected' | 'credit_note' | 'replacement' | 'write_off' | 'disposition'
  qty_base: number
  amount_paise: number
  reference: string | null
  note: string | null
  purchase_id: string | null
  created_by: string
  created_at: string
}

export interface ReturnReconciliation {
  qtyTotal: number
  acceptedQty: number
  rejectedQty: number
  pendingQty: number
  acknowledgedCount: number
  acknowledgedAt: string | null
  expectedValuePaise: number
  acceptedValuePaise: number
  rejectedValuePaise: number
  pendingValuePaise: number
  /** Value the supplier has accepted as claimable; equals expected until accepted/rejected qty are recorded. */
  claimableValuePaise: number
  creditedPaise: number
  replacementQty: number
  replacementValuePaise: number
  writtenOffPaise: number
  settledValuePaise: number
  outstandingClaimPaise: number
  /** Units of this return already physically disposed (returned -> disposed). */
  disposedQty: number
  /** Units of this return still eligible for disposition (qtyTotal - disposedQty). */
  disposableQty: number
}

export interface SupplierReturnEventView {
  id: string
  type: string
  qtyBase: number
  amountPaise: number
  reference: string | null
  note: string | null
  purchaseId: string | null
  createdBy: string
  createdAt: string
}

export interface SupplierReturnView {
  id: string
  returnNo: string
  supplierId: string
  supplierName: string | null
  purchaseId: string
  purchaseInvoiceNo: string | null
  purchaseDate: string | null
  purchaseLineId: string | null
  lotId: string
  productId: string
  productName: string
  skuCode: string
  batchNo: string
  expiryDate: string
  rack: string | null
  returnWindowDays: number | null
  returnTermsVerified: boolean
  termUnknown: boolean
  returnDeadline: string | null
  daysToReturnDeadline: number | null
  returnEligible: boolean
  deadlinePassed: boolean
  qtyBase: number
  expectedValuePaise: number
  reason: string
  status: SupplierReturnStatus
  notes: string | null
  createdBy: string
  createdAt: string
  dispatchedAt: string | null
  dispatchedBy: string | null
  /** Calendar days since dispatch against the store business date (null while not dispatched). */
  claimAgeDays: number | null
  events: SupplierReturnEventView[]
  reconciliation: ReturnReconciliation
  ledgerEntryIds: string[]
  /** Whether supplier terms are unverified; such returns are actionable review but assume no credit. */
  termsUnverified: boolean
}

export function readSupplierReturnRow(db: Db, storeId: string, id: string): SupplierReturnRow {
  const row = db.prepare('SELECT * FROM supplier_returns WHERE id = ? AND store_id = ?').get(id, storeId) as SupplierReturnRow | undefined
  if (!row) throw notFound('Supplier return')
  return row
}

export function readSupplierReturnEvents(db: Db, returnId: string): SupplierReturnEventRow[] {
  return db.prepare('SELECT * FROM supplier_return_events WHERE return_id = ? ORDER BY created_at ASC, rowid ASC').all(returnId) as unknown as SupplierReturnEventRow[]
}

/** Pure reconciliation of supplier-return events against the dispatched quantity/value. */
export function reconcileSupplierReturn(row: Pick<SupplierReturnRow, 'qty_base' | 'expected_value_paise' | 'return_no'>, events: SupplierReturnEventRow[]): ReturnReconciliation {
  const qtyTotal = Number(row.qty_base)
  const expected = Number(row.expected_value_paise)
  let acceptedQty = 0
  let rejectedQty = 0
  let acknowledgedCount = 0
  let acknowledgedAt: string | null = null
  let credited = 0
  let replacementQty = 0
  let writtenOff = 0
  let disposedQty = 0
  for (const event of events) {
    switch (event.type) {
      case 'acknowledged':
        acknowledgedCount += 1
        acknowledgedAt = event.created_at
        break
      case 'accepted':
        acceptedQty += Number(event.qty_base)
        break
      case 'rejected':
        rejectedQty += Number(event.qty_base)
        break
      case 'credit_note':
        credited += Number(event.amount_paise)
        break
      case 'replacement':
        replacementQty += Number(event.qty_base)
        break
      case 'write_off':
        writtenOff += Number(event.amount_paise)
        break
      case 'disposition':
        disposedQty += Number(event.qty_base)
        break
      default:
        break
    }
  }
  const pendingQty = Math.max(0, qtyTotal - acceptedQty - rejectedQty)
  const decided = acceptedQty + rejectedQty > 0
  const acceptedValue = decided ? divRound(BigInt(expected) * BigInt(acceptedQty), qtyTotal) : 0
  const rejectedValue = decided ? divRound(BigInt(expected) * BigInt(rejectedQty), qtyTotal) : 0
  const pendingValue = Math.max(0, expected - acceptedValue - rejectedValue)
  const claimableValue = decided ? acceptedValue : expected
  const replacementValue = divRound(BigInt(expected) * BigInt(replacementQty), qtyTotal)
  const settledValue = credited + replacementValue + writtenOff
  return {
    qtyTotal,
    acceptedQty,
    rejectedQty,
    pendingQty,
    acknowledgedCount,
    acknowledgedAt,
    expectedValuePaise: expected,
    acceptedValuePaise: acceptedValue,
    rejectedValuePaise: rejectedValue,
    pendingValuePaise: pendingValue,
    claimableValuePaise: claimableValue,
    creditedPaise: credited,
    replacementQty,
    replacementValuePaise: replacementValue,
    writtenOffPaise: writtenOff,
    settledValuePaise: settledValue,
    outstandingClaimPaise: Math.max(0, expected - settledValue),
    disposedQty,
    disposableQty: Math.max(0, qtyTotal - disposedQty),
  }
}

/** Derive status from the event reconciliation for a dispatched return. */
export function deriveReturnStatus(row: Pick<SupplierReturnRow, 'status' | 'qty_base' | 'expected_value_paise'>, recon: ReturnReconciliation): SupplierReturnStatus {
  if (row.status === 'draft' || row.status === 'cancelled') return row.status
  if (recon.expectedValuePaise === 0) {
    return recon.acceptedQty + recon.rejectedQty > 0 || recon.creditedPaise > 0 || recon.replacementQty > 0 ? 'settled' : 'dispatched'
  }
  if (recon.settledValuePaise >= recon.expectedValuePaise) return 'settled'
  if (recon.acceptedQty === 0 && recon.rejectedQty === recon.qtyTotal) return 'rejected'
  if (
    recon.acceptedQty + recon.rejectedQty > 0 ||
    recon.creditedPaise > 0 ||
    recon.replacementQty > 0 ||
    recon.writtenOffPaise > 0
  ) {
    return 'partially_settled'
  }
  return 'dispatched'
}

/** Recompute and persist the status of a dispatched return after an event. Must run in the caller's tx. */
export function refreshReturnStatus(db: Db, storeId: string, returnId: string): SupplierReturnRow {
  const row = readSupplierReturnRow(db, storeId, returnId)
  const recon = reconcileSupplierReturn(row, readSupplierReturnEvents(db, returnId))
  const next = deriveReturnStatus(row, recon)
  if (next !== row.status) {
    db.prepare('UPDATE supplier_returns SET status = ? WHERE id = ? AND store_id = ?').run(next, returnId, storeId)
    return { ...row, status: next }
  }
  return row
}

function termsForReturnLot(db: Db, storeId: string, lot: { supplier_id: string | null; expiry_date: string }, bd: string) {
  const supplier = lot.supplier_id
    ? (db.prepare('SELECT id, name, return_window_days, return_terms_verified, active FROM suppliers WHERE id = ? AND store_id = ?').get(lot.supplier_id, storeId) as
        | { id: string; name: string; return_window_days: number; return_terms_verified: number; active: number }
        | undefined)
    : undefined
  const verified = Boolean(supplier && supplier.return_terms_verified === 1)
  const termUnknown = !verified
  const windowDays = supplier ? Number(supplier.return_window_days ?? 0) : null
  const deadline = verified && windowDays !== null ? addDays(lot.expiry_date, -windowDays) : null
  const daysToDeadline = deadline ? daysBetween(bd, deadline) : null
  const returnEligible = deadline !== null && bd <= deadline
  return { supplier, verified, termUnknown, windowDays, deadline, daysToDeadline, returnEligible, deadlinePassed: deadline !== null && !returnEligible }
}

export function buildSupplierReturnView(ctx: ServiceContext, row: SupplierReturnRow): SupplierReturnView {
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const bd = businessDate(ctx)
  const lot = db.prepare('SELECT * FROM lots WHERE id = ? AND store_id = ?').get(row.lot_id, storeId) as
    | { id: string; supplier_id: string | null; expiry_date: string; batch_no: string; rack: string | null; purchase_id: string | null }
    | undefined
  const product = db.prepare('SELECT name, sku_code, default_rack FROM products WHERE id = ? AND store_id = ?').get(row.product_id, storeId) as
    | { name: string; sku_code: string; default_rack: string | null }
    | undefined
  const supplier = db.prepare('SELECT name FROM suppliers WHERE id = ? AND store_id = ?').get(row.supplier_id, storeId) as { name: string } | undefined
  const purchase = db.prepare('SELECT invoice_no, invoice_date FROM purchases WHERE id = ? AND store_id = ?').get(row.purchase_id, storeId) as
    | { invoice_no: string; invoice_date: string }
    | undefined
  const terms = lot ? termsForReturnLot(db, storeId, lot, bd) : null
  const events = readSupplierReturnEvents(db, row.id)
  const reconciliation = reconcileSupplierReturn(row, events)
  const ledgerEntries = db.prepare("SELECT id FROM ledger_entries WHERE store_id = ? AND doc_type = 'supplier_return' AND doc_id = ? ORDER BY created_at, rowid").all(storeId, row.id) as Array<{ id: string }>
  return {
    id: row.id,
    returnNo: row.return_no,
    supplierId: row.supplier_id,
    supplierName: supplier?.name ?? null,
    purchaseId: row.purchase_id,
    purchaseInvoiceNo: purchase?.invoice_no ?? null,
    purchaseDate: purchase?.invoice_date ?? null,
    purchaseLineId: row.purchase_line_id,
    lotId: row.lot_id,
    productId: row.product_id,
    productName: product?.name ?? '',
    skuCode: product?.sku_code ?? '',
    batchNo: lot?.batch_no ?? '',
    expiryDate: lot?.expiry_date ?? '',
    rack: lot?.rack ?? product?.default_rack ?? null,
    returnWindowDays: terms?.windowDays ?? null,
    returnTermsVerified: terms?.verified ?? false,
    termUnknown: terms?.termUnknown ?? true,
    returnDeadline: terms?.deadline ?? null,
    daysToReturnDeadline: terms?.daysToDeadline ?? null,
    returnEligible: terms?.returnEligible ?? false,
    deadlinePassed: terms?.deadlinePassed ?? false,
    qtyBase: Number(row.qty_base),
    expectedValuePaise: Number(row.expected_value_paise),
    reason: row.reason,
    status: row.status,
    notes: row.notes,
    createdBy: row.created_by,
    createdAt: row.created_at,
    dispatchedAt: row.dispatched_at,
    dispatchedBy: row.dispatched_by,
    claimAgeDays: row.dispatched_at ? Math.max(0, daysBetween(row.dispatched_at.slice(0, 10), bd)) : null,
    events: events.map((e) => ({
      id: e.id,
      type: e.type,
      qtyBase: Number(e.qty_base),
      amountPaise: Number(e.amount_paise),
      reference: e.reference,
      note: e.note,
      purchaseId: e.purchase_id,
      createdBy: e.created_by,
      createdAt: e.created_at,
    })),
    reconciliation,
    ledgerEntryIds: ledgerEntries.map((e) => e.id),
    termsUnverified: terms?.termUnknown ?? true,
  }
}

export function getSupplierReturn(ctx: ServiceContext, id: string): SupplierReturnView {
  assertAnyPermission(ctx, ['expiry.read', 'claim.manage', 'claim.settle', 'report.financial', 'report.inventory'])
  return buildSupplierReturnView(ctx, readSupplierReturnRow(ctx.db, ctx.actor.storeId, id))
}

export interface SupplierReturnFilters {
  status?: string
  supplierId?: string
  lotId?: string
  q?: string
  limit?: number
  offset?: number
}

export function listSupplierReturns(ctx: ServiceContext, filters: SupplierReturnFilters = {}): { items: SupplierReturnView[]; total: number } {
  assertAnyPermission(ctx, ['expiry.read', 'claim.manage', 'claim.settle', 'report.financial', 'report.inventory'])
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const where: string[] = ['sr.store_id = ?']
  const params: unknown[] = [storeId]
  if (filters.status) {
    if (!['draft', 'dispatched', 'partially_settled', 'settled', 'rejected', 'cancelled'].includes(filters.status)) throw badRequest('INVALID_STATUS_FILTER', 'Unknown supplier return status filter')
    where.push('sr.status = ?')
    params.push(filters.status)
  }
  if (filters.supplierId) {
    where.push('sr.supplier_id = ?')
    params.push(filters.supplierId)
  }
  if (filters.lotId) {
    where.push('sr.lot_id = ?')
    params.push(filters.lotId)
  }
  if (filters.q) {
    where.push('(sr.return_no LIKE ? OR COALESCE(s.name, \'\') LIKE ? OR COALESCE(l.batch_no, \'\') LIKE ?)')
    const like = `%${filters.q}%`
    params.push(like, like, like)
  }
  const whereSql = where.join(' AND ')
  const total = (
    db
      .prepare(
        `SELECT COUNT(*) AS c FROM supplier_returns sr LEFT JOIN suppliers s ON s.id = sr.supplier_id LEFT JOIN lots l ON l.id = sr.lot_id WHERE ${whereSql}`,
      )
      .get(...(params as never[])) as { c: number }
  ).c
  const limit = Math.min(Math.max(filters.limit ?? 50, 1), 200)
  const offset = Math.max(filters.offset ?? 0, 0)
  const rows = db
    .prepare(
      `SELECT sr.* FROM supplier_returns sr LEFT JOIN suppliers s ON s.id = sr.supplier_id LEFT JOIN lots l ON l.id = sr.lot_id
       WHERE ${whereSql} ORDER BY sr.created_at DESC, sr.return_no DESC LIMIT ? OFFSET ?`,
    )
    .all(...(params as never[]), limit, offset) as unknown as SupplierReturnRow[]
  return { items: rows.map((row) => buildSupplierReturnView(ctx, row)), total }
}

/** Quantity currently quarantined on behalf of a draft supplier return for the lot. */
function draftHeldQty(db: Db, lotId: string, excludeReturnId?: string): number {
  const sql = excludeReturnId
    ? "SELECT COALESCE(SUM(qty_base), 0) AS q FROM supplier_returns WHERE lot_id = ? AND status = 'draft' AND id <> ?"
    : "SELECT COALESCE(SUM(qty_base), 0) AS q FROM supplier_returns WHERE lot_id = ? AND status = 'draft'"
  const row = (excludeReturnId ? db.prepare(sql).get(lotId, excludeReturnId) : db.prepare(sql).get(lotId)) as { q: number }
  return Number(row.q ?? 0)
}

/**
 * Units this draft return currently holds that originally came from saleable stock
 * (i.e. that would be safe to move back to saleable on reduction/cancel). Quarantine
 * transfers for the return and releases back to saleable are both attributed to the
 * return, so the running net saleable outflow is the amount still held from saleable.
 */
function heldFromSaleable(db: Db, returnId: string): number {
  const row = db
    .prepare(
      "SELECT COALESCE(SUM(qty_delta), 0) AS q FROM stock_movements WHERE source_id = ? AND state = 'saleable' AND type IN ('supplier_return_quarantine', 'supplier_return_release')",
    )
    .get(returnId) as { q: number }
  return Math.max(0, -Number(row.q ?? 0))
}

export interface CreateSupplierReturnInput {
  lotId: string
  purchaseId?: string | null
  qtyBase: number
  expectedValuePaise?: number
  reason: 'expiry' | 'damage' | 'recall' | 'other'
  notes?: string | null
  /** Explicit owner override when the verified supplier return deadline has passed. Audit-recorded. */
  overrideDeadline?: boolean
}

export function createSupplierReturn(ctx: ServiceContext, input: CreateSupplierReturnInput): SupplierReturnView {
  assertPermission(ctx, EXPIRY_MANAGE_PERMISSION)
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const bd = businessDate(ctx)
  const nowDate = ctx.now()
  const now = nowDate.toISOString()
  if (!['expiry', 'damage', 'recall', 'other'].includes(input.reason)) throw badRequest('INVALID_REASON', 'Return reason must be expiry, damage, recall or other')
  if (!Number.isInteger(input.qtyBase) || input.qtyBase <= 0) throw badRequest('INVALID_QUANTITY', 'Return quantity must be a positive whole number of base units')
  const lot = getLot(db, storeId, input.lotId)
  if (!lot.supplier_id) throw conflict('LOT_NO_SUPPLIER', 'This stock lot has no supplier and cannot be returned to a supplier')
  const supplier = db.prepare('SELECT id, name, return_window_days, return_terms_verified, active FROM suppliers WHERE id = ? AND store_id = ?').get(lot.supplier_id, storeId) as
    | { id: string; name: string; return_window_days: number; return_terms_verified: number; active: number }
    | undefined
  if (!supplier) throw conflict('LOT_NO_SUPPLIER', 'The lot supplier no longer exists')
  const purchaseId = input.purchaseId ?? lot.purchase_id
  if (!purchaseId) {
    throw conflict('PURCHASE_REQUIRED', 'A supplier return must reference a posted source purchase; opening stock without a purchase cannot be returned here', {
      lotId: lot.id,
      hint: 'Record the original purchase or use the supplier claims process with a linked purchase receipt.',
    })
  }
  const purchase = db.prepare('SELECT id, supplier_id, status, invoice_no FROM purchases WHERE id = ? AND store_id = ?').get(purchaseId, storeId) as
    | { id: string; supplier_id: string; status: string; invoice_no: string }
    | undefined
  if (!purchase) throw notFound('Source purchase')
  if (purchase.status !== 'posted') throw conflict('PURCHASE_NOT_POSTED', 'Supplier returns must reference a posted source purchase', { status: purchase.status })
  if (purchase.supplier_id !== lot.supplier_id) throw conflict('SUPPLIER_MISMATCH', 'The source purchase supplier does not match the lot supplier')
  if (lot.purchase_id && lot.purchase_id !== purchaseId) throw conflict('PURCHASE_LOT_MISMATCH', 'The lot was received against a different purchase')

  const terms = termsForReturnLot(db, storeId, lot, bd)
  if (terms.verified && terms.deadline && bd > terms.deadline && !input.overrideDeadline) {
    throw conflict('RETURN_DEADLINE_PASSED', `The verified supplier return deadline (${terms.deadline}) has passed`, {
      returnDeadline: terms.deadline,
      businessDate: bd,
      daysPast: daysBetween(terms.deadline, bd),
      overrideHint: 'Resubmit with overrideDeadline: true to record an owner override (audited).',
    })
  }

  // INV-08 pooled-quarantine holds: a supplier return may consume free quarantine plus the
  // excursion's `supplier_return` disposition hold (the intended consumer), but never a
  // pending-excursion hold and never stock held by another draft supplier return.
  if (lotHasPendingExcursion(db, lot.id)) {
    throw conflict('LOT_UNDER_EXCURSION_REVIEW', 'A supplier return cannot be created for a lot under an open cold-storage excursion; disposition the review first', {
      lotId: lot.id,
      excursionIds: pendingExcursionIds(db, lot.id),
    })
  }
  const hold = getQuarantineHoldSummary(db, storeId, lot.id)
  const saleable = stockStateBalance(db, lot.id, 'saleable')
  const quarantined = stockStateBalance(db, lot.id, 'quarantined')
  const otherDraftHeld = draftHeldQty(db, lot.id)
  const available = saleable + hold.freeQtyBase + hold.supplierReturnHoldQtyBase
  if (input.qtyBase > available) {
    throw conflict('INSUFFICIENT_RETURNABLE_QTY', `Only ${Math.max(0, available)} base units of this lot are available to return`, {
      lotId: lot.id,
      available: Math.max(0, available),
      saleable,
      quarantined,
      heldByOtherDrafts: otherDraftHeld,
      ...holdDetails(hold),
      requested: input.qtyBase,
    })
  }
  const expectedValuePaise =
    input.expectedValuePaise === undefined
      ? divRound(BigInt(input.qtyBase) * BigInt(lot.landed_cost_micros), 1_000_000)
      : input.expectedValuePaise
  if (!Number.isInteger(expectedValuePaise) || expectedValuePaise < 0) throw badRequest('INVALID_VALUE', 'expectedValuePaise must be a non-negative integer paise amount')

  const id = newId()
  const { no: returnNo } = allocateSequence(db, storeId, { settingKey: 'reorder.next_return_no', table: 'supplier_returns', column: 'return_no', prefix: 'SR', now: nowDate })

  // Quarantine immediately: move as much as possible out of saleable; the rest is taken from
  // free quarantine first and then from the excursion's supplier_return disposition hold.
  const fromSaleable = Math.min(saleable, input.qtyBase)
  const restFromQuarantine = input.qtyBase - fromSaleable
  const fromFreeQuarantine = Math.min(restFromQuarantine, hold.freeQtyBase)
  const excursionHoldQty = restFromQuarantine - fromFreeQuarantine
  if (excursionHoldQty > hold.supplierReturnHoldQtyBase) {
    throw conflict('INSUFFICIENT_RETURNABLE_QTY', 'The supplier-return disposition hold is smaller than the requested return; re-check the lot hold state', { lotId: lot.id, ...holdDetails(hold), requested: input.qtyBase })
  }
  if (fromSaleable > 0) {
    moveStockState(db, {
      storeId,
      lotId: lot.id,
      productId: lot.product_id,
      type: 'supplier_return_quarantine',
      from: 'saleable',
      to: 'quarantined',
      qtyBase: fromSaleable,
      sourceType: 'supplier_return',
      sourceId: id,
      reason: `Supplier return ${returnNo} (${input.reason})`,
      actorUserId: ctx.actor.userId,
      businessDate: bd,
      now: nowDate,
    })
  }
  db.prepare(
    `INSERT INTO supplier_returns(id, store_id, return_no, supplier_id, purchase_id, purchase_line_id, lot_id, product_id, qty_base, expected_value_paise, reason, status, notes, created_by, created_at, excursion_hold_qty)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?)`,
  ).run(
    id,
    storeId,
    returnNo,
    lot.supplier_id,
    purchaseId,
    lot.purchase_line_id,
    lot.id,
    lot.product_id,
    input.qtyBase,
    expectedValuePaise,
    input.reason,
    input.notes ?? null,
    ctx.actor.userId,
    now,
    excursionHoldQty,
  )
  writeAudit(db, {
    storeId,
    actorUserId: ctx.actor.userId,
    action: 'supplier_return.created',
    entityType: 'supplier_return',
    entityId: id,
    reason: input.reason,
    after: {
      returnNo,
      lotId: lot.id,
      purchaseId,
      qtyBase: input.qtyBase,
      expectedValuePaise,
      fromSaleable,
      fromQuarantined: restFromQuarantine,
      fromFreeQuarantine,
      excursionHoldQty,
      holdsAtCreate: holdDetails(hold),
      status: 'draft',
      termUnknown: terms.termUnknown,
      deadlineOverride: Boolean(input.overrideDeadline && terms.deadline && bd > terms.deadline),
    },
    metadata: { overrideDeadline: Boolean(input.overrideDeadline), returnDeadline: terms.deadline, termUnknown: terms.termUnknown },
    now: nowDate,
  })
  return buildSupplierReturnView(ctx, readSupplierReturnRow(db, storeId, id))
}

export interface UpdateSupplierReturnInput {
  qtyBase?: number
  expectedValuePaise?: number
  reason?: 'expiry' | 'damage' | 'recall' | 'other'
  notes?: string | null
}

/** Correct a draft return; adjusts the quarantine hold and releases excess to saleable where safe. */
export function updateSupplierReturn(ctx: ServiceContext, id: string, input: UpdateSupplierReturnInput): SupplierReturnView {
  assertPermission(ctx, EXPIRY_MANAGE_PERMISSION)
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const bd = businessDate(ctx)
  const nowDate = ctx.now()
  const now = nowDate.toISOString()
  const row = readSupplierReturnRow(db, storeId, id)
  if (row.status !== 'draft') throw conflict('RETURN_NOT_DRAFT', 'Only draft supplier returns can be edited', { status: row.status })
  if (input.reason !== undefined && !['expiry', 'damage', 'recall', 'other'].includes(input.reason)) throw badRequest('INVALID_REASON', 'Return reason must be expiry, damage, recall or other')
  const lot = getLot(db, storeId, row.lot_id)
  const oldQty = Number(row.qty_base)
  const newQty = input.qtyBase ?? oldQty
  if (!Number.isInteger(newQty) || newQty <= 0) throw badRequest('INVALID_QUANTITY', 'Return quantity must be a positive whole number of base units')
  // INV-08: no edits while the lot is under an open excursion; a return linked to the
  // supplier_return disposition hold cannot be reduced/increased (dispatch or cancel instead);
  // and any other supplier-return disposition hold on this lot blocks edits conservatively.
  if (lotHasPendingExcursion(db, lot.id)) {
    throw conflict('LOT_UNDER_EXCURSION_REVIEW', 'A supplier return cannot be updated for a lot under an open cold-storage excursion; disposition the review first', { lotId: lot.id, excursionIds: pendingExcursionIds(db, lot.id) })
  }
  if (Number(row.excursion_hold_qty) > 0) {
    throw conflict('QUARANTINE_HELD_BY_EXCURSION', 'This supplier return is linked to the cold-storage excursion supplier-return hold; dispatch it or cancel it instead of editing the quantity', { returnId: id, excursionHoldQty: Number(row.excursion_hold_qty) })
  }
  if (getQuarantineHoldSummary(db, storeId, lot.id).hasSupplierReturnDispositionHold) {
    throw conflict('QUARANTINE_HELD_BY_EXCURSION', 'A cold-storage excursion supplier-return hold exists for this lot; release of that held quantity is not allowed', holdDetails(getQuarantineHoldSummary(db, storeId, lot.id)))
  }
  if (newQty !== oldQty) {
    const saleable = stockStateBalance(db, lot.id, 'saleable')
    const quarantined = stockStateBalance(db, lot.id, 'quarantined')
    if (newQty > oldQty) {
      const extra = newQty - oldQty
      const fromSaleable = Math.min(saleable, extra)
      const fromQuarantine = extra - fromSaleable
      const otherDraftHeld = draftHeldQty(db, lot.id, id)
      const freeQuarantine = Math.max(0, quarantined - oldQty - otherDraftHeld)
      if (fromQuarantine > freeQuarantine) {
        const availableExtra = Math.max(0, saleable + freeQuarantine)
        throw conflict('INSUFFICIENT_RETURNABLE_QTY', `Only ${availableExtra} additional base units of this lot are available to return`, {
          lotId: lot.id,
          available: availableExtra,
          currentReturnQty: oldQty,
          saleable,
          quarantined,
          heldByOtherDrafts: otherDraftHeld,
          requested: newQty,
        })
      }
      if (fromSaleable > 0) {
        moveStockState(db, {
          storeId,
          lotId: lot.id,
          productId: lot.product_id,
          type: 'supplier_return_quarantine',
          from: 'saleable',
          to: 'quarantined',
          qtyBase: fromSaleable,
          sourceType: 'supplier_return',
          sourceId: id,
          reason: `Supplier return ${row.return_no} adjusted (${input.reason ?? row.reason})`,
          actorUserId: ctx.actor.userId,
          businessDate: bd,
          now: nowDate,
        })
      }
    } else {
      const release = oldQty - newQty
      const releaseToSaleable = Math.min(release, heldFromSaleable(db, id))
      if (releaseToSaleable > 0) {
        moveStockState(db, {
          storeId,
          lotId: lot.id,
          productId: lot.product_id,
          type: 'supplier_return_release',
          from: 'quarantined',
          to: 'saleable',
          qtyBase: releaseToSaleable,
          sourceType: 'supplier_return',
          sourceId: id,
          reason: `Supplier return ${row.return_no} quantity reduced`,
          actorUserId: ctx.actor.userId,
          businessDate: bd,
          now: nowDate,
        })
      }
    }
  }
  let expected = Number(row.expected_value_paise)
  if (input.expectedValuePaise !== undefined) {
    if (!Number.isInteger(input.expectedValuePaise) || input.expectedValuePaise < 0) throw badRequest('INVALID_VALUE', 'expectedValuePaise must be a non-negative integer paise amount')
    expected = input.expectedValuePaise
  } else if (newQty !== oldQty) {
    expected = divRound(BigInt(newQty) * BigInt(lot.landed_cost_micros), 1_000_000)
  }
  db.prepare('UPDATE supplier_returns SET qty_base = ?, expected_value_paise = ?, reason = ?, notes = ? WHERE id = ? AND store_id = ?').run(
    newQty,
    expected,
    input.reason ?? row.reason,
    input.notes === undefined ? row.notes : input.notes,
    id,
    storeId,
  )
  writeAudit(db, {
    storeId,
    actorUserId: ctx.actor.userId,
    action: 'supplier_return.updated',
    entityType: 'supplier_return',
    entityId: id,
    before: { qtyBase: oldQty, expectedValuePaise: Number(row.expected_value_paise), reason: row.reason, notes: row.notes },
    after: { qtyBase: newQty, expectedValuePaise: expected, reason: input.reason ?? row.reason, notes: input.notes === undefined ? row.notes : input.notes },
    now: nowDate,
  })
  return buildSupplierReturnView(ctx, readSupplierReturnRow(db, storeId, id))
}

/** Dispatch a draft return: moves the whole returned quantity quarantined -> returned. */
export function dispatchSupplierReturn(ctx: ServiceContext, id: string): SupplierReturnView {
  assertPermission(ctx, RETURN_DISPATCH_PERMISSION)
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const bd = businessDate(ctx)
  const nowDate = ctx.now()
  const now = nowDate.toISOString()
  const row = readSupplierReturnRow(db, storeId, id)
  if (row.status !== 'draft') throw conflict('RETURN_NOT_DRAFT', 'Only draft supplier returns can be dispatched', { status: row.status })
  const lot = getLot(db, storeId, row.lot_id)
  if (lotHasPendingExcursion(db, lot.id)) {
    throw conflict('LOT_UNDER_EXCURSION_REVIEW', 'A supplier return cannot be dispatched for a lot under an open cold-storage excursion; disposition the review first', { lotId: lot.id, excursionIds: pendingExcursionIds(db, lot.id) })
  }
  const holdBeforeDispatch = getQuarantineHoldSummary(db, storeId, lot.id)
  const quarantined = stockStateBalance(db, lot.id, 'quarantined')
  if (quarantined < Number(row.qty_base)) {
    throw conflict('INSUFFICIENT_QUARANTINE', 'The quarantined quantity for this lot is less than the return quantity; the return cannot be dispatched', {
      lotId: lot.id,
      quarantined,
      requested: Number(row.qty_base),
    })
  }
  moveStockState(db, {
    storeId,
    lotId: lot.id,
    productId: lot.product_id,
    type: 'supplier_return_dispatch',
    from: 'quarantined',
    to: 'returned',
    qtyBase: Number(row.qty_base),
    sourceType: 'supplier_return',
    sourceId: id,
    reason: `Supplier return ${row.return_no} dispatched`,
    actorUserId: ctx.actor.userId,
    businessDate: bd,
    now: nowDate,
  })
  db.prepare("UPDATE supplier_returns SET status = 'dispatched', dispatched_at = ?, dispatched_by = ? WHERE id = ? AND store_id = ?").run(now, ctx.actor.userId, id, storeId)
  writeAudit(db, {
    storeId,
    actorUserId: ctx.actor.userId,
    action: 'supplier_return.dispatched',
    entityType: 'supplier_return',
    entityId: id,
    before: { status: 'draft', quarantined },
    after: { status: 'dispatched', dispatchedAt: now, qtyBase: Number(row.qty_base), state: 'returned', excursionHoldQty: Number(row.excursion_hold_qty ?? 0), holdsBeforeDispatch: holdDetails(holdBeforeDispatch) },
    now: nowDate,
  })
  return buildSupplierReturnView(ctx, readSupplierReturnRow(db, storeId, id))
}

/** Cancel a draft return and release any saleable units it quarantined. Dispatched returns cannot be cancelled. */
export function cancelSupplierReturn(ctx: ServiceContext, id: string, input: { reason?: string | null } = {}): SupplierReturnView {
  assertPermission(ctx, EXPIRY_MANAGE_PERMISSION)
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const bd = businessDate(ctx)
  const nowDate = ctx.now()
  const now = nowDate.toISOString()
  const row = readSupplierReturnRow(db, storeId, id)
  if (row.status !== 'draft') throw conflict('RETURN_NOT_DRAFT', 'Only draft supplier returns can be cancelled; dispatched returns must be settled through claim events', { status: row.status })
  const lot = getLot(db, storeId, row.lot_id)
  if (lotHasPendingExcursion(db, lot.id)) {
    throw conflict('LOT_UNDER_EXCURSION_REVIEW', 'A supplier return cannot be cancelled for a lot under an open cold-storage excursion; disposition the review first', { lotId: lot.id, excursionIds: pendingExcursionIds(db, lot.id) })
  }
  const cancelHold = getQuarantineHoldSummary(db, storeId, lot.id)
  if (cancelHold.hasSupplierReturnDispositionHold) {
    throw conflict('QUARANTINE_HELD_BY_EXCURSION', 'A cold-storage excursion supplier-return hold exists for this lot; cancelling this return cannot release held stock to saleable', holdDetails(cancelHold))
  }
  const release = heldFromSaleable(db, id)
  if (release > 0) {
    moveStockState(db, {
      storeId,
      lotId: lot.id,
      productId: lot.product_id,
      type: 'supplier_return_release',
      from: 'quarantined',
      to: 'saleable',
      qtyBase: release,
      sourceType: 'supplier_return',
      sourceId: id,
      reason: `Supplier return ${row.return_no} cancelled`,
      actorUserId: ctx.actor.userId,
      businessDate: bd,
      now: nowDate,
    })
  }
  db.prepare("UPDATE supplier_returns SET status = 'cancelled' WHERE id = ? AND store_id = ?").run(id, storeId)
  writeAudit(db, {
    storeId,
    actorUserId: ctx.actor.userId,
    action: 'supplier_return.cancelled',
    entityType: 'supplier_return',
    entityId: id,
    reason: input.reason ?? null,
    before: { status: 'draft', qtyBase: Number(row.qty_base) },
    after: { status: 'cancelled', releasedToSaleable: release, excursionHoldQty: Number(row.excursion_hold_qty ?? 0), holdsBeforeCancel: holdDetails(cancelHold) },
    now: nowDate,
  })
  return buildSupplierReturnView(ctx, readSupplierReturnRow(db, storeId, id))
}

function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export type SupplierReturnSlipFormat = 'html' | 'json' | 'text'

export interface SupplierReturnSlip {
  format: SupplierReturnSlipFormat
  filename: string
  contentType: string
  body: string | SupplierReturnView
}

/** Local dispatch slip / return evidence. Read-only; renders from persisted state. */
export function getSupplierReturnSlip(ctx: ServiceContext, id: string, format: SupplierReturnSlipFormat = 'html'): SupplierReturnSlip {
  if (!['html', 'json', 'text'].includes(format)) throw badRequest('INVALID_FORMAT', 'format must be html, json or text')
  const detail = getSupplierReturn(ctx, id)
  const store = ctx.db.prepare('SELECT name, address, city, state, gstin, drug_licence_no FROM stores WHERE id = ?').get(ctx.actor.storeId) as {
    name: string
    address: string | null
    city: string | null
    state: string | null
    gstin: string | null
    drug_licence_no: string | null
  }
  if (format === 'json') return { format, filename: `${detail.returnNo}.json`, contentType: 'application/json; charset=utf-8', body: detail }
  if (format === 'text') {
    const lines = [
      'SUPPLIER RETURN SLIP',
      `Return No: ${detail.returnNo}    Status: ${detail.status}`,
      `Store: ${store.name}${store.gstin ? ` (GSTIN ${store.gstin})` : ''}`,
      `Supplier: ${detail.supplierName ?? detail.supplierId}`,
      `Source purchase: ${detail.purchaseInvoiceNo ?? detail.purchaseId}${detail.purchaseDate ? ` dated ${detail.purchaseDate}` : ''}`,
      `Product: ${detail.productName} [${detail.skuCode}]  Batch: ${detail.batchNo}  Expiry: ${detail.expiryDate}`,
      `Quantity: ${detail.qtyBase} base units   Reason: ${detail.reason}`,
      `Expected value: ${formatPaise(detail.expectedValuePaise)}`,
      `Return deadline: ${detail.returnDeadline ?? 'supplier terms unverified'}${detail.termUnknown ? ' (terms unverified - review)' : ''}`,
      `Dispatched: ${detail.dispatchedAt ?? 'not yet dispatched'}`,
      detail.notes ? `Notes: ${detail.notes}` : '',
      '',
      'Supplier acknowledgement: ____________________    Date: ____________',
      'Authorised receiver: ____________________    Date: ____________',
    ].filter((l) => l !== '')
    return { format, filename: `${detail.returnNo}.txt`, contentType: 'text/plain; charset=utf-8', body: lines.join('\n') + '\n' }
  }
  const rows: string[] = [
    `<tr><th>Product</th><td>${escapeHtml(detail.productName)} (${escapeHtml(detail.skuCode)})</td></tr>`,
    `<tr><th>Batch / expiry</th><td>${escapeHtml(detail.batchNo)} / ${escapeHtml(detail.expiryDate)}</td></tr>`,
    `<tr><th>Quantity</th><td>${detail.qtyBase} ${escapeHtml(detail.productName ? 'base units' : '')}</td></tr>`,
    `<tr><th>Reason</th><td>${escapeHtml(detail.reason)}</td></tr>`,
    `<tr><th>Expected value</th><td>${escapeHtml(formatPaise(detail.expectedValuePaise))}</td></tr>`,
    `<tr><th>Source purchase</th><td>${escapeHtml(detail.purchaseInvoiceNo ?? detail.purchaseId)}${detail.purchaseDate ? ` dated ${escapeHtml(detail.purchaseDate)}` : ''}</td></tr>`,
    `<tr><th>Return deadline</th><td>${escapeHtml(detail.returnDeadline ?? 'Supplier terms unverified - review required')}</td></tr>`,
    `<tr><th>Status</th><td>${escapeHtml(detail.status)}${detail.dispatchedAt ? ` (dispatched ${escapeHtml(detail.dispatchedAt)})` : ''}</td></tr>`,
  ]
  const html = [
    '<!doctype html>',
    '<html lang="en"><head><meta charset="utf-8"><title>Supplier return ' + escapeHtml(detail.returnNo) + '</title>',
    '<style>body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;margin:24px;color:#111}h1{font-size:20px;margin:0 0 4px}h2{font-size:15px;margin:18px 0 6px}table{border-collapse:collapse;width:100%;max-width:760px}th,td{text-align:left;padding:6px 8px;border-bottom:1px solid #ddd;vertical-align:top}th{width:190px;color:#444}.meta{color:#555;font-size:13px}.sign{display:flex;gap:48px;margin-top:44px;max-width:760px}.sign div{flex:1;border-top:1px solid #333;padding-top:6px;font-size:13px}@media print{body{margin:12mm}}</style>',
    '</head><body>',
    `<h1>Supplier Return Slip</h1><div class="meta">${escapeHtml(store.name)}${store.gstin ? ` &middot; GSTIN ${escapeHtml(store.gstin)}` : ''}${store.drug_licence_no ? ` &middot; Licence ${escapeHtml(store.drug_licence_no)}` : ''}</div>`,
    `<p class="meta">Return No <strong>${escapeHtml(detail.returnNo)}</strong> &middot; Supplier <strong>${escapeHtml(detail.supplierName ?? detail.supplierId)}</strong></p>`,
    '<table>' + rows.join('') + '</table>',
    detail.notes ? `<h2>Notes</h2><p>${escapeHtml(detail.notes)}</p>` : '',
    '<div class="sign"><div>Supplier acknowledgement / stamp</div><div>Authorised receiver</div><div>Date</div></div>',
    '<p class="meta">This slip records physical stock quarantine/dispatch only. Supplier credit is recognised only when a credit-note event is recorded.</p>',
    '</body></html>',
  ].join('\n')
  return { format, filename: `${detail.returnNo}.html`, contentType: 'text/html; charset=utf-8', body: html }
}

/** Re-export for other modules that need a stock-state check on a specific lot. */
export function lotStockBalance(db: Db, lotId: string, state: StockState): number {
  return stockStateBalance(db, lotId, state)
}
