/**
 * CRM-04 — staff-entered phone / approved-messaging orders with pickup or
 * delivery fulfilment.
 *
 * Scope and boundaries
 * --------------------
 * - Orders are entered **by staff** after a phone call or a message received on
 *   an approved messaging channel (WhatsApp/SMS/other). There is no WhatsApp /
 *   SMS API integration, no webhook and no outbound message: `source` records
 *   how the order arrived and `consent_contact` records that the caller agreed
 *   to be contacted. Nothing is sent over the network; local-first throughout.
 * - Minimal caller data: name + phone, an explicit contact-consent flag and an
 *   optional note on how consent was given. A saved `customerId` may be linked
 *   (or is auto-linked when exactly one active customer matches the phone, or
 *   created on the first deposit receipt). Patient/prescriber data is never
 *   copied onto an order; restricted lines carry only a `prescriptionId` link.
 * - Catalogue lines: one line per product (`unitCode` + `qtyUnits`, defaulting
 *   to the product's default sale unit). Lines are validated against the same
 *   rules as sale posting: active product, sellable unit, non-splittable pack
 *   rule, effective dated classification. Unsupported Schedule X / NDPS and
 *   unverified / missing classifications are blocked at intake, exactly as at
 *   a sale.
 * - Rx gate: Schedule H/H1 or `prescription_required` lines may be entered and
 *   held (stock can be picked/reserved), but dispatch and billing require a
 *   verified prescription line with enough remaining authorised quantity for
 *   the units being fulfilled. The commit-time sale gate is still the final
 *   authority; this service pre-checks with the same codes so the order view
 *   can show `rxGate` before the counter.
 * - Fulfilment lifecycle: `waiting -> partially_ready -> ready -> dispatched
 *   -> completed`, or `cancelled`. Pickup orders go `ready -> completed` (no
 *   dispatch step); delivery orders may be dispatched once fully ready and are
 *   completed by billing. `dispatched` holds remain reserved until the sale.
 * - Holds reuse the shared `reservations` table and inventory ledger
 *   (source_type='staff_order', source_id=order id; saleable -> reserved).
 *   A sale consumes them through the normal `reservationIds` consume-on-sale
 *   path; `cancel` releases **only** this order's active holds back to
 *   saleable and preserves every order/line/event/audit row. Holds have no
 *   expiry; expired/recalled lots are released by the shared expiry sweep and
 *   the order readiness is reconciled from the remaining active holds.
 * - Billing: `complete` either posts a new sale through the normal sales
 *   pipeline (`sale` payload; items default to the order's ready units, and
 *   the order's active holds for those products are passed as explicit
 *   `reservationIds` so the sale consumes them) or links an already-posted
 *   invoice (`saleId`). Multiple partial invoices are allowed; fulfilment is
 *   cumulatively tracked in `staff_order_sales` and `staff_order_lines`.
 *   A product can appear only once on an order, so holds map to lines by
 *   product. Invoice customer/prescription defaults come from the order.
 * - Deposits: `POST /staff-orders/:id/deposits` records a finance customer
 *   receipt (unapplied advance) through `createPayment` — negative customer
 *   ledger entry, `payments` row, cash movement on the open shift for cash,
 *   audit — and links it to the order. At `complete` (unless `applyDeposit:
 *   false`) the order's unapplied advances are applied to the new sale's
 *   customer ledger entry first: the deposit is added as a `credit` tender for
 *   the applied amount, so caller tenders must sum to `total - depositApplied`
 *   (`409/400 DEPOSIT_TENDER_MISMATCH` otherwise) and the advance is allocated
 *   to that invoice. A sale with no customer ledger entry (fully paid cash /
 *   UPI / card) leaves the advance unapplied on the customer account for a
 *   later bill or refund, which is documented. Cancelling an order does not
 *   move money: its receipts remain customer advances on the ledger.
 * - Fulfilment/billing permissions: `order.manage` (owner, pharmacist,
 *   cashier) for intake, edits, readiness, dispatch, cancel and completion;
 *   completion also needs `sale.create`; deposits need `payment.manage`.
 *   Viewing needs `customer.read` (or `order.manage`). Every state change is
 *   audited (`staff_order.*`) and appended to `staff_order_events`.
 */
import { z } from 'zod'
import type { Db } from '../db'
import { newId, toJson, fromJson, withImmediate, withIdempotentOperation, pagination } from '../db'
import type { ServiceContext } from '../context'
import { assertPermission, businessDate } from '../context'
import { writeAudit } from '../audit'
import { badRequest, conflict, forbidden, notFound } from '../../shared/errors'
import { isIsoDate } from '../../shared/dates'
import {
  getProduct,
  getProductUnit,
  getProductUnits,
  getRuleForDate,
  listEligibleLots,
  moveStockState,
  type ProductRow,
  type ProductUnitRow,
  type ProductRuleRow,
} from './inventory-core'
import { expireStaleReservations } from './inventory'
import { createPayment, type PaymentMode } from './ledger'
import { createSale, quoteSale, type SaleRequest, type SaleView } from './sales'
import { getCustomerRow, type CustomerRow } from './customers'
import { rxLineRemainingQty } from './prescriptions'
// ──────────────────────────────── Constants ─────────────────────────────────

const PHONE_RE = /^[+0-9()\-\s]{6,20}$/
export const ORDER_SOURCES = ['phone', 'whatsapp', 'sms', 'other'] as const
export const ORDER_STATUSES = ['waiting', 'partially_ready', 'ready', 'dispatched', 'completed', 'cancelled'] as const
export const ORDER_FULFILLMENT = ['pickup', 'delivery'] as const
export const DEPOSIT_MODES = ['cash', 'upi', 'card', 'bank'] as const

export type OrderSource = (typeof ORDER_SOURCES)[number]
export type OrderStatus = (typeof ORDER_STATUSES)[number]
export type OrderFulfillment = (typeof ORDER_FULFILLMENT)[number]
export type DepositMode = (typeof DEPOSIT_MODES)[number]

const ACTIVE_STATUSES: OrderStatus[] = ['waiting', 'partially_ready', 'ready', 'dispatched']

function assertViewAccess(ctx: Pick<ServiceContext, 'actor'>): void {
  // customer.read is held by every counter/finance role; order.manage holders can always view.
  if (!ctx.actor.permissions.has('customer.read') && !ctx.actor.permissions.has('order.manage')) {
    throw forbidden('Missing permission: customer.read or order.manage', { permission: 'customer.read' })
  }
}

function validatePhone(value: string | null | undefined, field = 'customerPhone'): string {
  const trimmed = (value ?? '').trim()
  if (!trimmed) throw badRequest('VALIDATION_ERROR', `${field} is required`)
  if (!PHONE_RE.test(trimmed)) throw badRequest('INVALID_PHONE', 'Phone may contain digits, spaces, +, - and parentheses (6-20 characters)')
  return trimmed
}

function phoneDigits(phone: string | null | undefined): string {
  return String(phone ?? '').replace(/\D/g, '')
}

/** True when a DB write hit the one-invoice-one-order unique backstop on staff_order_sales. */
function isUniqueStaffOrderSaleLinkError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /UNIQUE constraint failed: staff_order_sales/i.test(message)
}

// ──────────────────────────────── Row shapes ────────────────────────────────

interface StaffOrderRow {
  id: string
  store_id: string
  order_no: string
  source: OrderSource
  customer_id: string | null
  customer_name: string
  customer_phone: string
  consent_contact: number
  consent_note: string | null
  fulfillment_type: OrderFulfillment
  delivery_address: string | null
  delivery_window: string | null
  prescription_id: string | null
  notes: string | null
  status: OrderStatus
  order_date: string
  created_by: string
  created_at: string
  updated_at: string
  ready_at: string | null
  dispatched_at: string | null
  completed_at: string | null
  cancelled_at: string | null
  cancelled_by: string | null
  cancel_reason: string | null
  sale_id: string | null
  linked_at: string | null
}

interface StaffOrderLineRow {
  id: string
  order_id: string
  line_no: number
  product_id: string
  unit_code: string
  qty_units: number
  qty_base: number
  ready_qty_base: number
  fulfilled_qty_base: number
  sale_line_id: string | null
  notes: string | null
  created_at: string
}

interface StaffOrderEventRow {
  id: string
  store_id: string
  order_id: string
  action: string
  actor_user_id: string | null
  note: string | null
  metadata_json: string | null
  created_at: string
}

interface StaffOrderDepositRow {
  id: string
  store_id: string
  order_id: string
  amount_paise: number
  mode: DepositMode
  reference: string | null
  note: string | null
  payment_id: string
  ledger_entry_id: string
  received_by: string
  received_at: string
}

interface StaffOrderSaleRow {
  id: string
  store_id: string
  order_id: string
  sale_id: string
  amount_paise: number
  linked_by: string
  linked_at: string
}

interface OrderReservationRow {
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
  consumed_sale_id: string | null
}

interface PrescriptionRow {
  id: string
  store_id: string
  patient_name: string
  prescriber_name: string
  reference: string | null
  status: string
  verified_by: string | null
  verified_at: string | null
}

interface PrescriptionLineRow {
  id: string
  prescription_id: string
  product_id: string
  authorized_qty_base: number
  fulfilled_qty_base: number
  refills_allowed: number
  match_status: 'matched' | 'mismatch' | 'unverified'
  verified_by: string | null
  verified_at: string | null
  created_at: string
}

// ─────────────────────────────── Lookups ───────────────────────────────────

function getOrderRow(db: Db, storeId: string, orderId: string): StaffOrderRow {
  const row = db.prepare('SELECT * FROM staff_orders WHERE id = ? AND store_id = ?').get(orderId, storeId) as StaffOrderRow | undefined
  if (!row) throw notFound('Staff order')
  return row
}

function getOrderLines(db: Db, orderId: string): StaffOrderLineRow[] {
  return db.prepare('SELECT * FROM staff_order_lines WHERE order_id = ? ORDER BY line_no ASC, rowid ASC').all(orderId) as unknown as StaffOrderLineRow[]
}

function getOrderDeposits(db: Db, storeId: string, orderId: string): StaffOrderDepositRow[] {
  return db
    .prepare('SELECT * FROM staff_order_deposits WHERE store_id = ? AND order_id = ? ORDER BY received_at ASC, rowid ASC')
    .all(storeId, orderId) as unknown as StaffOrderDepositRow[]
}

function getOrderSales(db: Db, storeId: string, orderId: string): StaffOrderSaleRow[] {
  return db.prepare('SELECT * FROM staff_order_sales WHERE store_id = ? AND order_id = ? ORDER BY linked_at ASC, rowid ASC').all(storeId, orderId) as unknown as StaffOrderSaleRow[]
}

function activeOrderReservations(db: Db, storeId: string, orderId: string, productId?: string): OrderReservationRow[] {
  if (productId) {
    return db
      .prepare("SELECT * FROM reservations WHERE store_id = ? AND source_type = 'staff_order' AND source_id = ? AND product_id = ? AND status = 'active' ORDER BY created_at ASC, rowid ASC")
      .all(storeId, orderId, productId) as unknown as OrderReservationRow[]
  }
  return db
    .prepare("SELECT * FROM reservations WHERE store_id = ? AND source_type = 'staff_order' AND source_id = ? AND status = 'active' ORDER BY created_at ASC, rowid ASC")
    .all(storeId, orderId) as unknown as OrderReservationRow[]
}

function writeOrderEvent(
  db: Db,
  order: Pick<StaffOrderRow, 'id' | 'store_id'>,
  action: string,
  actorUserId: string | null,
  note: string | null,
  metadata: Record<string, unknown>,
  now: Date,
): void {
  db.prepare('INSERT INTO staff_order_events(id, store_id, order_id, action, actor_user_id, note, metadata_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    newId(),
    order.store_id,
    order.id,
    action,
    actorUserId,
    note,
    toJson(metadata),
    now.toISOString(),
  )
}

function defaultSaleUnit(db: Db, productId: string): ProductUnitRow {
  const units = getProductUnits(db, productId)
  const preferred = units.find((u) => u.can_sell === 1 && u.is_default_sale === 1) ?? units.find((u) => u.can_sell === 1)
  if (!preferred) throw conflict('UNIT_NOT_SELLABLE', 'This product has no sellable unit', { productId })
  return preferred
}

interface ResolvedLine {
  product: ProductRow
  unit: ProductUnitRow
  rule: ProductRuleRow
  qtyUnits: number
  qtyBase: number
  requiresPrescription: boolean
  notes: string | null
}

/**
 * Validate one requested catalogue line against the same rules as sale
 * posting: active product, sellable unit, non-splittable pack rule, and an
 * effective classification that is not Schedule X / NDPS or unverified.
 */
function resolveOrderLine(
  db: Db,
  storeId: string,
  bd: string,
  input: { productId: string; unitCode?: string | null; qtyUnits: number; notes?: string | null },
): ResolvedLine {
  const product = getProduct(db, storeId, input.productId)
  if (product.status !== 'active') throw conflict('PRODUCT_ARCHIVED', `"${product.name}" is archived and cannot be ordered`, { productId: product.id })
  const unit = input.unitCode ? getProductUnit(db, product.id, input.unitCode) : defaultSaleUnit(db, product.id)
  if (!unit.can_sell) throw conflict('UNIT_NOT_SELLABLE', `Unit "${unit.code}" cannot be used for sales of ${product.name}`, { productId: product.id, unitCode: unit.code })
  if (!product.splittable && unit.factor_to_base !== product.pack_size_base) {
    throw conflict('UNIT_NOT_SELLABLE', `"${product.name}" is not splittable; order/sell whole packs only`, {
      productId: product.id,
      unitCode: unit.code,
      factorToBase: unit.factor_to_base,
      packSizeBase: product.pack_size_base,
    })
  }
  if (!Number.isInteger(input.qtyUnits) || input.qtyUnits <= 0) throw badRequest('INVALID_QUANTITY', 'Order quantity must be a positive whole number of sale units')
  const qtyBase = input.qtyUnits * unit.factor_to_base
  if (!Number.isSafeInteger(qtyBase)) throw badRequest('INVALID_QUANTITY', 'Order quantity is too large')
  const rule = getRuleForDate(db, storeId, product.id, bd)
  if (!rule) throw conflict('CLASSIFICATION_UNVERIFIED', `No effective classification rule covers "${product.name}" for ${bd}; it cannot be ordered`, { productId: product.id, businessDate: bd })
  if (rule.schedule === 'x' || rule.schedule === 'ndps') {
    throw conflict('PRODUCT_BLOCKED', `Schedule ${rule.schedule.toUpperCase()} products are out of scope for this POC and cannot be ordered`, {
      productId: product.id,
      schedule: rule.schedule,
      reason: rule.schedule === 'x' ? 'SCHEDULE_X_UNSUPPORTED' : 'NDPS_UNSUPPORTED',
    })
  }
  if (rule.schedule === 'unverified' || !rule.classification_verified) {
    throw conflict('CLASSIFICATION_UNVERIFIED', `The drug classification for "${product.name}" has not been verified; it cannot be ordered`, {
      productId: product.id,
      schedule: rule.schedule,
      classificationVerified: Boolean(rule.classification_verified),
    })
  }
  return {
    product,
    unit,
    rule,
    qtyUnits: input.qtyUnits,
    qtyBase,
    requiresPrescription: rule.schedule === 'h' || rule.schedule === 'h1' || rule.prescription_required === 1,
    notes: input.notes?.trim() || null,
  }
}

// ─────────────────────────────── Rx gate ────────────────────────────────────

export interface OrderRxLineStatus {
  lineId: string
  productId: string
  schedule: string | null
  required: boolean
  /** True when this line is covered (or needs no prescription) for the evaluated quantity. */
  ok: boolean
  note: string | null
}

export interface OrderRxGate {
  required: boolean
  ok: boolean
  code: string | null
  message: string | null
  prescriptionId: string | null
  lines: OrderRxLineStatus[]
}

/**
 * Evaluate the Rx gate for a set of order lines and the base quantity being
 * fulfilled for each line. Mirrors the commit-time sale gate: a restricted
 * line needs a verified, non-rejected prescription with a verified matched
 * line for the same product and enough remaining authorised quantity.
 */
export function evaluateOrderRx(
  ctx: Pick<ServiceContext, 'db' | 'actor'>,
  order: Pick<StaffOrderRow, 'store_id' | 'prescription_id'>,
  lines: StaffOrderLineRow[],
  qtyBaseByLine: Map<string, number>,
): OrderRxGate {
  const db = ctx.db
  const storeId = order.store_id
  const bd = businessDate(ctx as ServiceContext)
  const statuses: OrderRxLineStatus[] = []
  let required = false
  let blocked: { code: string; message: string; details: Record<string, unknown> } | null = null
  const requiredLines: Array<{ line: StaffOrderLineRow; qtyBase: number; schedule: string }> = []
  for (const line of lines) {
    const rule = getRuleForDate(db, storeId, line.product_id, bd)
    const qtyBase = qtyBaseByLine.get(line.id) ?? 0
    const lineRequired = Boolean(rule && (rule.schedule === 'h' || rule.schedule === 'h1' || rule.prescription_required === 1))
    if (rule && (rule.schedule === 'x' || rule.schedule === 'ndps')) {
      blocked = {
        code: 'PRODUCT_BLOCKED',
        message: `Schedule ${rule.schedule.toUpperCase()} products are out of scope for this POC`,
        details: { lineId: line.id, productId: line.product_id, schedule: rule.schedule },
      }
    } else if (!rule || rule.schedule === 'unverified' || !rule.classification_verified) {
      blocked ??= {
        code: 'CLASSIFICATION_UNVERIFIED',
        message: 'The classification for this product is unverified; the order cannot be fulfilled',
        details: { lineId: line.id, productId: line.product_id, schedule: rule?.schedule ?? null },
      }
    }
    if (lineRequired) {
      required = true
      if (qtyBase > 0) requiredLines.push({ line, qtyBase, schedule: rule!.schedule })
    }
    statuses.push({
      lineId: line.id,
      productId: line.product_id,
      schedule: rule?.schedule ?? null,
      required: lineRequired,
      ok: !lineRequired || qtyBase <= 0,
      note: lineRequired ? (rule?.schedule === 'h1' ? 'Schedule H1 — prescription + H1 register at billing' : 'Prescription required at billing') : null,
    })
  }
  if (blocked) {
    return { required, ok: false, code: blocked.code, message: blocked.message, prescriptionId: order.prescription_id, lines: statuses }
  }
  if (requiredLines.length === 0) {
    return { required, ok: true, code: null, message: null, prescriptionId: order.prescription_id, lines: statuses }
  }
  const fail = (code: string, message: string): OrderRxGate => {
    for (const s of statuses) if (s.required) s.ok = false
    return { required: true, ok: false, code, message, prescriptionId: order.prescription_id, lines: statuses }
  }
  if (!order.prescription_id) {
    return fail('RX_REQUIRED', 'A verified prescription is required for the restricted items on this order before billing/dispatch')
  }
  const rx = db.prepare('SELECT * FROM prescriptions WHERE id = ? AND store_id = ?').get(order.prescription_id, storeId) as PrescriptionRow | undefined
  if (!rx) return fail('RX_VERIFICATION_REQUIRED', 'The linked prescription was not found; link a verified prescription before billing')
  if (rx.status === 'rejected') return fail('RX_REJECTED', 'The linked prescription was rejected and cannot be dispensed')
  if (!['verified', 'partially_fulfilled', 'fulfilled'].includes(rx.status)) {
    return fail('RX_VERIFICATION_REQUIRED', 'The linked prescription has not been verified by a pharmacist')
  }
  const rxLines = db.prepare('SELECT * FROM prescription_lines WHERE prescription_id = ? ORDER BY rowid ASC').all(rx.id) as unknown as PrescriptionLineRow[]
  const verifiedMatched = rxLines.filter((l) => l.match_status === 'matched' && l.verified_at)
  const pending = new Map<string, number>()
  for (const needed of requiredLines) {
    let chosen: PrescriptionLineRow | null = null
    for (const rl of verifiedMatched) {
      if (rl.product_id !== needed.line.product_id) continue
      const available = rxLineRemainingQty(rl) - (pending.get(rl.id) ?? 0)
      if (available > 0) {
        chosen = rl
        break
      }
    }
    const productLines = rxLines.filter((l) => l.product_id === needed.line.product_id)
    if (!chosen) {
      if (productLines.length === 0) return fail('RX_LINE_MISMATCH', 'The linked prescription does not authorise this product')
      if (productLines.every((l) => !l.verified_at || l.match_status !== 'matched')) {
        return fail('RX_VERIFICATION_REQUIRED', 'The prescription line for this product has not been verified by a pharmacist')
      }
      const remaining = verifiedMatched
        .filter((l) => l.product_id === needed.line.product_id)
        .reduce((max, l) => Math.max(max, rxLineRemainingQty(l) - (pending.get(l.id) ?? 0)), 0)
      return fail('RX_QUANTITY_EXCEEDED', `Only ${Math.max(0, remaining)} base units remain authorised on the prescription for this product`)
    }
    const remaining = rxLineRemainingQty(chosen) - (pending.get(chosen.id) ?? 0)
    if (remaining < needed.qtyBase) {
      return fail('RX_QUANTITY_EXCEEDED', `Only ${Math.max(0, remaining)} base units remain authorised on the prescription for this product`)
    }
    pending.set(chosen.id, (pending.get(chosen.id) ?? 0) + needed.qtyBase)
    const status = statuses.find((s) => s.lineId === needed.line.id)
    if (status) status.ok = true
  }
  return { required: true, ok: true, code: null, message: null, prescriptionId: order.prescription_id, lines: statuses }
}

// ─────────────────────── Reservation / readiness helpers ───────────────────

function releaseOrderLineReservations(ctx: ServiceContext, order: StaffOrderRow, productId: string, now: Date): number {
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const bd = businessDate(ctx)
  const reservations = activeOrderReservations(db, storeId, order.id, productId)
  let released = 0
  for (const r of reservations) {
    moveStockState(db, {
      storeId,
      lotId: r.lot_id,
      productId,
      type: 'reservation_release',
      from: 'reserved',
      to: 'saleable',
      qtyBase: Number(r.qty_base),
      sourceType: 'staff_order',
      sourceId: order.id,
      reason: `Staff order ${order.order_no} hold released`,
      actorUserId: ctx.actor.userId,
      businessDate: bd,
      now,
    })
    db.prepare("UPDATE reservations SET status = 'released', released_at = ? WHERE id = ? AND status = 'active'").run(now.toISOString(), r.id)
    released += Number(r.qty_base)
  }
  return released
}

/** Release up to `qtyBase` of this order's active holds for a product back to saleable. */
function releaseOrderReservationQty(ctx: ServiceContext, order: StaffOrderRow, productId: string, qtyBase: number, now: Date, reason: string): number {
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const bd = businessDate(ctx)
  if (qtyBase <= 0) return 0
  const active = activeOrderReservations(db, storeId, order.id, productId).reverse()
  let remaining = qtyBase
  let released = 0
  for (const r of active) {
    if (remaining <= 0) break
    const rowQty = Number(r.qty_base)
    const take = Math.min(rowQty, remaining)
    if (take <= 0) continue
    moveStockState(db, {
      storeId,
      lotId: r.lot_id,
      productId,
      type: 'reservation_release',
      from: 'reserved',
      to: 'saleable',
      qtyBase: take,
      sourceType: 'staff_order',
      sourceId: order.id,
      reason,
      actorUserId: ctx.actor.userId,
      businessDate: bd,
      now,
    })
    const nowStr = now.toISOString()
    if (take === rowQty) {
      db.prepare("UPDATE reservations SET status = 'released', released_at = ? WHERE id = ? AND status = 'active'").run(nowStr, r.id)
    } else {
      db.prepare('UPDATE reservations SET qty_base = ? WHERE id = ? AND status = ?').run(rowQty - take, r.id, 'active')
      db.prepare(
        `INSERT INTO reservations(id, store_id, lot_id, product_id, qty_base, status, source_type, source_id, expires_at, created_by, created_at, released_at)
         VALUES (?, ?, ?, ?, ?, 'released', 'staff_order', ?, NULL, ?, ?, ?)`,
      ).run(newId(), storeId, r.lot_id, productId, take, order.id, ctx.actor.userId, nowStr, nowStr)
    }
    released += take
    remaining -= take
  }
  return released
}

/**
 * Set a line's ready (held) quantity in base units: release this order's
 * existing holds for the product, then reserve the desired quantity FEFO.
 * `desiredBase` must be 0..remaining base and a multiple of the line factor.
 */
function setOrderLineReady(
  ctx: ServiceContext,
  order: StaffOrderRow,
  line: StaffOrderLineRow,
  factor: number,
  desiredBase: number,
  now: Date,
): { reservationIds: string[]; reservedQty: number } {
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const bd = businessDate(ctx)
  const remainingBase = Number(line.qty_base) - Number(line.fulfilled_qty_base)
  if (!Number.isInteger(desiredBase) || desiredBase < 0 || desiredBase > remainingBase) {
    throw badRequest('INVALID_READY_QTY', `Ready quantity must be between 0 and the remaining ${remainingBase} base units`, {
      lineId: line.id,
      remainingQtyBase: remainingBase,
      requestedReadyQtyBase: desiredBase,
    })
  }
  if (desiredBase % factor !== 0) {
    throw badRequest('INVALID_READY_QTY', `Ready quantity must be a whole number of "${line.unit_code}" units (factor ${factor})`, {
      lineId: line.id,
      factor,
      requestedReadyQtyBase: desiredBase,
    })
  }
  releaseOrderLineReservations(ctx, order, line.product_id, now)
  if (desiredBase === 0) {
    db.prepare('UPDATE staff_order_lines SET ready_qty_base = 0 WHERE id = ?').run(line.id)
    return { reservationIds: [], reservedQty: 0 }
  }
  const lots = listEligibleLots(db, storeId, line.product_id, bd)
  const available = lots.reduce((sum, lot) => sum + lot.saleable, 0)
  if (available < desiredBase) {
    // Throwing rolls back the release above: the previous holds stay intact.
    throw conflict('INSUFFICIENT_STOCK', `Only ${available} eligible saleable base units are available for this product`, {
      productId: line.product_id,
      available,
      requested: desiredBase,
    })
  }
  let remaining = desiredBase
  const reservationIds: string[] = []
  for (const lot of lots) {
    if (remaining <= 0) break
    const take = Math.min(remaining, lot.saleable)
    if (take <= 0) continue
    const reservationId = newId()
    moveStockState(db, {
      storeId,
      lotId: lot.id,
      productId: line.product_id,
      type: 'reservation',
      from: 'saleable',
      to: 'reserved',
      qtyBase: take,
      sourceType: 'staff_order',
      sourceId: order.id,
      reason: `Reserved for staff order ${order.order_no}`,
      actorUserId: ctx.actor.userId,
      businessDate: bd,
      now,
    })
    db.prepare(
      `INSERT INTO reservations(id, store_id, lot_id, product_id, qty_base, status, source_type, source_id, expires_at, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, 'active', 'staff_order', ?, NULL, ?, ?)`,
    ).run(reservationId, storeId, lot.id, line.product_id, take, order.id, ctx.actor.userId, now.toISOString())
    reservationIds.push(reservationId)
    remaining -= take
  }
  db.prepare('UPDATE staff_order_lines SET ready_qty_base = ? WHERE id = ?').run(desiredBase, line.id)
  return { reservationIds, reservedQty: desiredBase }
}

/**
 * Reconcile stored line readiness/fulfilment and the order status from the
 * authoritative sources: active order reservations (ready), posted linked
 * sales (fulfilled) and the requested quantities. Safe to call on read paths
 * (inside a write unit) after the shared reservation expiry sweep.
 */
function reconcileOrder(ctx: ServiceContext, order: StaffOrderRow, now: Date): StaffOrderRow {
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const nowStr = now.toISOString()
  const lines = getOrderLines(db, order.id)
  for (const line of lines) {
    const readyBase = activeOrderReservations(db, storeId, order.id, line.product_id).reduce((sum, r) => sum + Number(r.qty_base), 0)
    const fulfilledRow = db
      .prepare(
        `SELECT COALESCE(SUM(sl.qty_base), 0) AS qty FROM staff_order_sales sos
         JOIN sales s ON s.id = sos.sale_id AND s.store_id = sos.store_id
         JOIN sale_lines sl ON sl.sale_id = s.id
         WHERE sos.store_id = ? AND sos.order_id = ? AND s.status = 'posted' AND sl.product_id = ?`,
      )
      .get(storeId, order.id, line.product_id) as { qty: number }
    const fulfilledBase = Math.min(Number(line.qty_base), Number(fulfilledRow.qty ?? 0))
    if (Number(line.ready_qty_base) !== readyBase || Number(line.fulfilled_qty_base) !== fulfilledBase) {
      db.prepare('UPDATE staff_order_lines SET ready_qty_base = ?, fulfilled_qty_base = ? WHERE id = ?').run(readyBase, fulfilledBase, line.id)
    }
  }
  const freshLines = getOrderLines(db, order.id)
  if (order.status === 'cancelled') return order
  const allFulfilled = freshLines.length > 0 && freshLines.every((l) => Number(l.fulfilled_qty_base) >= Number(l.qty_base))
  let nextStatus: OrderStatus = order.status
  let readyAt = order.ready_at
  if (allFulfilled) {
    nextStatus = 'completed'
  } else if (order.status === 'dispatched') {
    nextStatus = 'dispatched'
  } else {
    const allReady = freshLines.every((l) => Number(l.ready_qty_base) >= Number(l.qty_base) - Number(l.fulfilled_qty_base))
    const anyReady = freshLines.some((l) => Number(l.ready_qty_base) > 0)
    const anyFulfilled = freshLines.some((l) => Number(l.fulfilled_qty_base) > 0)
    nextStatus = allReady ? 'ready' : anyReady || anyFulfilled ? 'partially_ready' : 'waiting'
    readyAt = nextStatus === 'ready' ? (order.ready_at ?? nowStr) : null
  }
  // Header coherence (VOID/RETURN ruling): completed_at / sale_id / linked_at follow the
  // posted linked invoices. When a linked invoice is voided, fulfilLment is recomputed from
  // POSTED sales only, so the order reopens (e.g. back to waiting) and the stale completed
  // stamp + latest-sale pointer are cleared; staff_order_sales keeps the voided-invoice row
  // as history. A later re-completion links a new invoice and sets the header again.
  const latestPostedLink = db
    .prepare(
      `SELECT sos.sale_id AS sale_id, sos.linked_at AS linked_at FROM staff_order_sales sos
       JOIN sales s ON s.id = sos.sale_id AND s.store_id = sos.store_id
       WHERE sos.store_id = ? AND sos.order_id = ? AND s.status = 'posted'
       ORDER BY sos.linked_at DESC, sos.rowid DESC LIMIT 1`,
    )
    .get(storeId, order.id) as { sale_id: string; linked_at: string } | undefined
  const nextSaleId = latestPostedLink?.sale_id ?? null
  const nextLinkedAt = latestPostedLink?.linked_at ?? null
  const nextCompletedAt = nextStatus === 'completed' ? (order.completed_at ?? nowStr) : null
  if (
    nextStatus !== order.status ||
    readyAt !== order.ready_at ||
    nextSaleId !== order.sale_id ||
    nextLinkedAt !== order.linked_at ||
    nextCompletedAt !== order.completed_at
  ) {
    db.prepare(
      'UPDATE staff_orders SET status = ?, ready_at = ?, completed_at = ?, sale_id = ?, linked_at = ?, updated_at = ? WHERE id = ? AND store_id = ?',
    ).run(nextStatus, readyAt, nextCompletedAt, nextSaleId, nextLinkedAt, nowStr, order.id, storeId)
    return getOrderRow(db, storeId, order.id)
  }
  return order
}

/** Sweep elapsed/recalled/lot-expired holds once, then reconcile the order. */
function settleOrder(ctx: ServiceContext, orderId: string): StaffOrderRow {
  expireStaleReservations(ctx)
  const db = ctx.db
  const storeId = ctx.actor.storeId
  return reconcileOrder(ctx, getOrderRow(db, storeId, orderId), ctx.now())
}

function reconcileAllOrders(ctx: ServiceContext): void {
  expireStaleReservations(ctx)
  const db = ctx.db
  const storeId = ctx.actor.storeId
  // Reconcile every order (including completed ones): if a linked invoice was voided, the
  // list must reopen/clear it exactly like GET /staff-orders/:id does after voidSale.
  const rows = db.prepare('SELECT id FROM staff_orders WHERE store_id = ?').all(storeId) as Array<{ id: string }>
  const now = ctx.now()
  for (const r of rows) reconcileOrder(ctx, getOrderRow(db, storeId, r.id), now)
}

// ─────────────────────────────── Order view ─────────────────────────────────

export interface OrderLineView {
  id: string
  lineNo: number
  productId: string
  productName: string
  skuCode: string
  strength: string | null
  baseUnitLabel: string
  unitCode: string
  unitLabel: string
  unitFactor: number
  schedule: string | null
  requiresPrescription: boolean
  rxVerified: boolean
  qtyUnits: number
  qtyBase: number
  readyQtyBase: number
  readyQtyUnits: number
  fulfilledQtyBase: number
  remainingQtyBase: number
  remainingQtyUnits: number
  availableSaleableBase: number
  saleLineId: string | null
  notes: string | null
}

export interface OrderDepositView {
  id: string
  amountPaise: number
  mode: string
  reference: string | null
  note: string | null
  paymentId: string
  ledgerEntryId: string
  receivedBy: string
  receivedAt: string
  /** Remaining unapplied amount on the linked finance payment (amount − all allocations). */
  unappliedPaise: number
  /** Portion of this receipt allocated to invoices linked to this order. */
  appliedToOrderPaise: number
}

export interface OrderSaleLinkView {
  linkId: string
  saleId: string
  invoiceNo: string
  businessDate: string
  totalPaise: number
  status: string
  linkedAt: string
  linkedBy: string
}

export interface OrderEventView {
  id: string
  action: string
  actorUserId: string | null
  actorName: string | null
  note: string | null
  metadata: Record<string, unknown>
  createdAt: string
}

export interface OrderView {
  id: string
  orderNo: string
  source: OrderSource
  status: OrderStatus
  customerId: string | null
  customerName: string
  customerPhone: string
  consentContact: boolean
  consentNote: string | null
  fulfillmentType: OrderFulfillment
  deliveryAddress: string | null
  deliveryWindow: string | null
  prescriptionId: string | null
  notes: string | null
  orderDate: string
  createdBy: string
  createdAt: string
  updatedAt: string
  readyAt: string | null
  dispatchedAt: string | null
  completedAt: string | null
  cancelledAt: string | null
  cancelledBy: string | null
  cancelReason: string | null
  saleId: string | null
  linkedAt: string | null
  active: boolean
  lines: OrderLineView[]
  readyQtyBase: number
  fulfilledQtyBase: number
  remainingQtyBase: number
  allReady: boolean
  allFulfilled: boolean
  rxRequired: boolean
  rxOk: boolean
  rxGate: OrderRxGate
  reservations: Array<{ id: string; productId: string; lotId: string; batchNo: string | null; expiryDate: string | null; qtyBase: number; status: string }>
  sales: OrderSaleLinkView[]
  deposits: OrderDepositView[]
  depositPaise: number
  unappliedDepositPaise: number
  depositAppliedToOrderPaise: number
  events: OrderEventView[]
}

function buildOrderView(ctx: ServiceContext, order: StaffOrderRow): OrderView {
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const bd = businessDate(ctx)
  const lines = getOrderLines(db, order.id)
  const remainingByLine = new Map<string, number>()
  for (const line of lines) {
    remainingByLine.set(line.id, Math.max(0, Number(line.qty_base) - Number(line.fulfilled_qty_base)))
  }
  const rxGate = evaluateOrderRx(ctx, order, lines, remainingByLine)
  const rxByLine = new Map(rxGate.lines.map((s) => [s.lineId, s]))
  const lineViews: OrderLineView[] = lines.map((line) => {
    const product = db.prepare('SELECT * FROM products WHERE id = ? AND store_id = ?').get(line.product_id, storeId) as ProductRow | undefined
    const unit = getProductUnits(db, line.product_id).find((u) => u.code === line.unit_code)
    const factor = unit?.factor_to_base ?? 1
    const rule = getRuleForDate(db, storeId, line.product_id, bd)
    const rx = rxByLine.get(line.id)
    const readyBase = Number(line.ready_qty_base)
    const fulfilledBase = Number(line.fulfilled_qty_base)
    const remainingBase = Math.max(0, Number(line.qty_base) - fulfilledBase)
    const availableSaleable = listEligibleLots(db, storeId, line.product_id, bd).reduce((sum, lot) => sum + lot.saleable, 0)
    return {
      id: line.id,
      lineNo: line.line_no,
      productId: line.product_id,
      productName: product?.name ?? '',
      skuCode: product?.sku_code ?? '',
      strength: product?.strength ?? null,
      baseUnitLabel: product?.base_unit_label ?? '',
      unitCode: line.unit_code,
      unitLabel: unit?.label ?? line.unit_code,
      unitFactor: factor,
      schedule: rule?.schedule ?? null,
      requiresPrescription: Boolean(rx?.required ?? (rule && (rule.schedule === 'h' || rule.schedule === 'h1' || rule.prescription_required === 1))),
      rxVerified: Boolean(rx?.ok ?? true),
      qtyUnits: Number(line.qty_units),
      qtyBase: Number(line.qty_base),
      readyQtyBase: readyBase,
      readyQtyUnits: factor > 0 ? readyBase / factor : readyBase,
      fulfilledQtyBase: fulfilledBase,
      remainingQtyBase: remainingBase,
      remainingQtyUnits: factor > 0 ? remainingBase / factor : remainingBase,
      availableSaleableBase: availableSaleable,
      saleLineId: line.sale_line_id,
      notes: line.notes,
    }
  })
  const reservationRows = db
    .prepare(
      `SELECT r.id, r.product_id, r.lot_id, r.qty_base, r.status, l.batch_no, l.expiry_date
       FROM reservations r LEFT JOIN lots l ON l.id = r.lot_id
       WHERE r.store_id = ? AND r.source_type = 'staff_order' AND r.source_id = ?
       ORDER BY r.created_at ASC, r.rowid ASC`,
    )
    .all(storeId, order.id) as Array<{ id: string; product_id: string; lot_id: string; qty_base: number; status: string; batch_no: string | null; expiry_date: string | null }>
  const salesLinks = getOrderSales(db, storeId, order.id).map((link) => {
    const sale = db
      .prepare('SELECT id, invoice_no, business_date, total_paise, status FROM sales WHERE id = ? AND store_id = ?')
      .get(link.sale_id, storeId) as { id: string; invoice_no: string; business_date: string; total_paise: number; status: string } | undefined
    return {
      linkId: link.id,
      saleId: link.sale_id,
      invoiceNo: sale?.invoice_no ?? '',
      businessDate: sale?.business_date ?? '',
      totalPaise: Number(sale?.total_paise ?? link.amount_paise),
      status: sale?.status ?? 'unknown',
      linkedAt: link.linked_at,
      linkedBy: link.linked_by,
    }
  })
  const linkSaleIds = new Set(salesLinks.map((s) => s.saleId))
  const deposits = getOrderDeposits(db, storeId, order.id).map((d) => {
    const allocated = Number(
      (db.prepare('SELECT COALESCE(SUM(amount_paise), 0) AS q FROM allocations WHERE payment_id = ?').get(d.payment_id) as { q: number }).q ?? 0,
    )
    let appliedToOrder = 0
    if (linkSaleIds.size > 0) {
      const rows = db
        .prepare(
          `SELECT a.amount_paise AS amount, e.doc_id AS doc_id FROM allocations a JOIN ledger_entries e ON e.id = a.entry_id
           WHERE a.payment_id = ? AND e.doc_type = 'sale'`,
        )
        .all(d.payment_id) as Array<{ amount: number; doc_id: string | null }>
      for (const r of rows) if (r.doc_id && linkSaleIds.has(r.doc_id)) appliedToOrder += Number(r.amount ?? 0)
    }
    return {
      id: d.id,
      amountPaise: Number(d.amount_paise),
      mode: d.mode,
      reference: d.reference,
      note: d.note,
      paymentId: d.payment_id,
      ledgerEntryId: d.ledger_entry_id,
      receivedBy: d.received_by,
      receivedAt: d.received_at,
      unappliedPaise: Math.max(0, Number(d.amount_paise) - allocated),
      appliedToOrderPaise: appliedToOrder,
    }
  })
  const events = db
    .prepare(
      `SELECT e.*, u.display_name AS actor_name FROM staff_order_events e LEFT JOIN users u ON u.id = e.actor_user_id
       WHERE e.order_id = ? ORDER BY e.created_at ASC, e.rowid ASC`,
    )
    .all(order.id) as unknown as Array<StaffOrderEventRow & { actor_name: string | null }>
  const readyBase = lineViews.reduce((sum, l) => sum + l.readyQtyBase, 0)
  const fulfilledBase = lineViews.reduce((sum, l) => sum + l.fulfilledQtyBase, 0)
  const remainingBase = lineViews.reduce((sum, l) => sum + l.remainingQtyBase, 0)
  const allFulfilled = lineViews.length > 0 && lineViews.every((l) => l.remainingQtyBase === 0)
  const allReady = lineViews.length > 0 && lineViews.every((l) => l.readyQtyBase >= l.remainingQtyBase)
  return {
    id: order.id,
    orderNo: order.order_no,
    source: order.source,
    status: order.status,
    customerId: order.customer_id,
    customerName: order.customer_name,
    customerPhone: order.customer_phone,
    consentContact: order.consent_contact === 1,
    consentNote: order.consent_note,
    fulfillmentType: order.fulfillment_type,
    deliveryAddress: order.delivery_address,
    deliveryWindow: order.delivery_window,
    prescriptionId: order.prescription_id,
    notes: order.notes,
    orderDate: order.order_date,
    createdBy: order.created_by,
    createdAt: order.created_at,
    updatedAt: order.updated_at,
    readyAt: order.ready_at,
    dispatchedAt: order.dispatched_at,
    completedAt: order.completed_at,
    cancelledAt: order.cancelled_at,
    cancelledBy: order.cancelled_by,
    cancelReason: order.cancel_reason,
    saleId: order.sale_id,
    linkedAt: order.linked_at,
    active: ACTIVE_STATUSES.includes(order.status),
    lines: lineViews,
    readyQtyBase: readyBase,
    fulfilledQtyBase: fulfilledBase,
    remainingQtyBase: remainingBase,
    allReady,
    allFulfilled,
    rxRequired: rxGate.required,
    rxOk: rxGate.ok,
    rxGate,
    reservations: reservationRows.map((r) => ({
      id: r.id,
      productId: r.product_id,
      lotId: r.lot_id,
      batchNo: r.batch_no,
      expiryDate: r.expiry_date,
      qtyBase: Number(r.qty_base),
      status: r.status,
    })),
    sales: salesLinks,
    deposits,
    depositPaise: deposits.reduce((sum, d) => sum + d.amountPaise, 0),
    unappliedDepositPaise: deposits.reduce((sum, d) => sum + d.unappliedPaise, 0),
    depositAppliedToOrderPaise: deposits.reduce((sum, d) => sum + d.appliedToOrderPaise, 0),
    events: events.map((e) => ({
      id: e.id,
      action: e.action,
      actorUserId: e.actor_user_id,
      actorName: e.actor_name,
      note: e.note,
      metadata: fromJson<Record<string, unknown>>(e.metadata_json, {}),
      createdAt: e.created_at,
    })),
  }
}

function viewForOrder(ctx: ServiceContext, orderId: string, opts: { settle?: boolean } = {}): OrderView {
  const order = opts.settle === false ? getOrderRow(ctx.db, ctx.actor.storeId, orderId) : settleOrder(ctx, orderId)
  return buildOrderView(ctx, order)
}

// ───────────────────────────── Input validation ─────────────────────────────

const orderLineInputSchema = z.object({
  productId: z.string().trim().min(1),
  unitCode: z.string().trim().min(1).max(40).optional().nullable(),
  qtyUnits: z.number().int().positive(),
  notes: z.string().trim().max(300).optional().nullable(),
})

export const staffOrderCreateSchema = z.object({
  idempotencyKey: z.string().trim().min(1).max(160),
  source: z.enum(ORDER_SOURCES),
  customerId: z.string().trim().min(1).optional().nullable(),
  customerName: z.string().trim().max(120).optional().nullable(),
  customerPhone: z.string().trim().max(30).optional().nullable(),
  consentContact: z.boolean(),
  consentNote: z.string().trim().max(300).optional().nullable(),
  fulfillmentType: z.enum(ORDER_FULFILLMENT),
  deliveryAddress: z.string().trim().max(500).optional().nullable(),
  deliveryWindow: z.string().trim().max(120).optional().nullable(),
  prescriptionId: z.string().trim().min(1).optional().nullable(),
  notes: z.string().trim().max(1000).optional().nullable(),
  lines: z.array(orderLineInputSchema).min(1).max(100),
})

export const staffOrderUpdateSchema = z.object({
  source: z.enum(ORDER_SOURCES).optional(),
  customerId: z.string().trim().min(1).optional().nullable(),
  customerName: z.string().trim().max(120).optional().nullable(),
  customerPhone: z.string().trim().max(30).optional().nullable(),
  consentContact: z.boolean().optional(),
  consentNote: z.string().trim().max(300).optional().nullable(),
  fulfillmentType: z.enum(ORDER_FULFILLMENT).optional(),
  deliveryAddress: z.string().trim().max(500).optional().nullable(),
  deliveryWindow: z.string().trim().max(120).optional().nullable(),
  prescriptionId: z.string().trim().min(1).optional().nullable(),
  notes: z.string().trim().max(1000).optional().nullable(),
  lines: z.array(orderLineInputSchema).min(1).max(100).optional(),
})

export const staffOrderReadySchema = z.object({
  lines: z.array(z.object({ lineId: z.string().trim().min(1), readyUnits: z.number().int().nonnegative() })).min(1).max(100).optional(),
})

export const staffOrderDispatchSchema = z.object({ note: z.string().trim().max(300).optional().nullable() })
export const staffOrderCancelSchema = z.object({ reason: z.string().trim().max(500).optional().nullable() })

const orderSaleTenderSchema = z.object({
  mode: z.enum(['cash', 'upi', 'card', 'credit']),
  amountPaise: z.number().int().positive(),
  tenderedPaise: z.number().int().nonnegative().optional(),
  reference: z.string().trim().max(120).optional().nullable(),
  status: z.enum(['pending', 'confirmed']).optional(),
})

const orderSaleItemSchema = z.object({
  productId: z.string().trim().min(1),
  unitCode: z.string().trim().min(1).max(40).optional(),
  qtyUnits: z.number().int().positive(),
  lots: z.array(z.object({ lotId: z.string().trim().min(1), qtyBase: z.number().int().positive() })).min(1).optional(),
  unitPricePaise: z.number().int().positive().optional(),
  discountPaise: z.number().int().nonnegative().optional(),
})

const orderSaleSchema = z.object({
  items: z.array(orderSaleItemSchema).min(1).max(100).optional(),
  tenders: z.array(orderSaleTenderSchema).min(1).max(20).optional(),
  shiftId: z.string().trim().min(1).optional(),
  customerId: z.string().trim().min(1).optional(),
  customer: z
    .object({
      name: z.string().trim().min(1).max(120).optional(),
      phone: z.string().trim().max(30).optional().nullable(),
      gstin: z.string().trim().max(20).optional().nullable(),
      stateCode: z.string().trim().max(2).optional().nullable(),
      customerType: z.enum(['individual', 'business']).optional(),
      address: z.string().trim().max(500).optional().nullable(),
    })
    .optional(),
  prescriptionId: z.string().trim().min(1).optional(),
  billDiscountPaise: z.number().int().nonnegative().optional(),
  roundOff: z.boolean().optional(),
  notes: z.string().trim().max(1000).optional(),
})

export const staffOrderCompleteSchema = z.object({
  idempotencyKey: z.string().trim().min(1).max(160),
  saleId: z.string().trim().min(1).optional(),
  sale: orderSaleSchema.optional(),
  applyDeposit: z.boolean().optional(),
})

export const staffOrderDepositSchema = z.object({
  idempotencyKey: z.string().trim().min(1).max(160),
  amountPaise: z.number().int().positive(),
  mode: z.enum(DEPOSIT_MODES),
  reference: z.string().trim().max(120).optional().nullable(),
  note: z.string().trim().max(300).optional().nullable(),
})

export type StaffOrderCreateRequest = z.infer<typeof staffOrderCreateSchema>
export type StaffOrderUpdateRequest = z.infer<typeof staffOrderUpdateSchema>
export type StaffOrderReadyRequest = z.infer<typeof staffOrderReadySchema>
export type StaffOrderDispatchRequest = z.infer<typeof staffOrderDispatchSchema>
export type StaffOrderCancelRequest = z.infer<typeof staffOrderCancelSchema>
export type StaffOrderCompleteRequest = z.infer<typeof staffOrderCompleteSchema>
export type StaffOrderDepositRequest = z.infer<typeof staffOrderDepositSchema>

// ─────────────────────────────── Create ─────────────────────────────────────

export function createStaffOrder(ctx: ServiceContext, input: StaffOrderCreateRequest): OrderView {
  assertPermission(ctx, 'order.manage')
  const { idempotencyKey, ...payload } = input
  return withIdempotentOperation(
    ctx.db,
    { storeId: ctx.actor.storeId, key: idempotencyKey, operationType: 'staff_order.create', payload, now: ctx.now() },
    () => {
      const db = ctx.db
      const storeId = ctx.actor.storeId
      const now = ctx.now()
      const nowStr = now.toISOString()
      const bd = businessDate(ctx)
      if ((input.source === 'whatsapp' || input.source === 'sms') && !input.consentContact) {
        throw badRequest('CONSENT_REQUIRED', 'Orders received by messaging require recorded customer consent to contact', { source: input.source })
      }
      let customerId: string | null = input.customerId ?? null
      let customerName = (input.customerName ?? '').trim()
      let customerPhone = (input.customerPhone ?? '').trim()
      if (customerId) {
        const customer = getCustomerRow(db, storeId, customerId)
        if (!customer.active) throw conflict('CUSTOMER_INACTIVE', 'This customer is inactive and cannot be linked to an order', { customerId })
        if (!customerName) customerName = customer.name
        if (!customerPhone) customerPhone = customer.phone ?? ''
      }
      if (!customerName) throw badRequest('VALIDATION_ERROR', 'Caller name is required for a staff-entered order')
      customerPhone = validatePhone(customerPhone)
      if (input.fulfillmentType === 'delivery' && !(input.deliveryAddress ?? '').trim()) {
        throw badRequest('DELIVERY_ADDRESS_REQUIRED', 'A delivery address is required for delivery orders')
      }
      if (input.prescriptionId) {
        const rx = db.prepare('SELECT id FROM prescriptions WHERE id = ? AND store_id = ?').get(input.prescriptionId, storeId)
        if (!rx) throw notFound('Prescription')
      }
      const seenProducts = new Set<string>()
      const resolved: ResolvedLine[] = []
      for (const line of input.lines) {
        if (seenProducts.has(line.productId)) {
          throw badRequest('DUPLICATE_ORDER_LINE', 'A product can appear only once on an order; adjust its quantity instead', { productId: line.productId })
        }
        seenProducts.add(line.productId)
        resolved.push(resolveOrderLine(db, storeId, bd, line))
      }
      // Auto-link a unique active customer with the same phone number (caller convenience; no new profile).
      if (!customerId) {
        const digits = phoneDigits(customerPhone)
        if (digits.length >= 6) {
          const candidates = (db.prepare('SELECT * FROM customers WHERE store_id = ? AND active = 1').all(storeId) as unknown as CustomerRow[]).filter(
            (c) => c.phone && phoneDigits(c.phone) === digits,
          )
          if (candidates.length === 1) customerId = candidates[0].id
        }
      }
      const count = (db.prepare('SELECT COUNT(*) AS c FROM staff_orders WHERE store_id = ?').get(storeId) as { c: number }).c
      const orderNo = `SO-${String(count + 1).padStart(4, '0')}`
      const orderId = newId()
      db.prepare(
        `INSERT INTO staff_orders(id, store_id, order_no, source, customer_id, customer_name, customer_phone, consent_contact, consent_note, fulfillment_type,
           delivery_address, delivery_window, prescription_id, notes, status, order_date, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'waiting', ?, ?, ?, ?)`,
      ).run(
        orderId,
        storeId,
        orderNo,
        input.source,
        customerId,
        customerName,
        customerPhone,
        input.consentContact ? 1 : 0,
        input.consentNote?.trim() || null,
        input.fulfillmentType,
        input.deliveryAddress?.trim() || null,
        input.deliveryWindow?.trim() || null,
        input.prescriptionId ?? null,
        input.notes?.trim() || null,
        bd,
        ctx.actor.userId,
        nowStr,
        nowStr,
      )
      resolved.forEach((line, index) => {
        db.prepare(
          `INSERT INTO staff_order_lines(id, order_id, line_no, product_id, unit_code, qty_units, qty_base, ready_qty_base, fulfilled_qty_base, notes, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)`,
        ).run(newId(), orderId, index + 1, line.product.id, line.unit.code, line.qtyUnits, line.qtyBase, line.notes, nowStr)
      })
      const order = getOrderRow(db, storeId, orderId)
      writeOrderEvent(db, order, 'created', ctx.actor.userId, input.notes?.trim() || null, {
        source: input.source,
        fulfillmentType: input.fulfillmentType,
        customerId,
        lines: resolved.map((l) => ({ productId: l.product.id, unitCode: l.unit.code, qtyUnits: l.qtyUnits, qtyBase: l.qtyBase })),
        consentContact: input.consentContact,
      }, now)
      writeAudit(db, {
        storeId,
        actorUserId: ctx.actor.userId,
        action: 'staff_order.created',
        entityType: 'staff_order',
        entityId: orderId,
        after: {
          orderNo,
          source: input.source,
          fulfillmentType: input.fulfillmentType,
          customerId,
          customerName,
          customerPhone,
          consentContact: input.consentContact,
          status: 'waiting',
          lines: resolved.map((l) => ({ productId: l.product.id, unitCode: l.unit.code, qtyUnits: l.qtyUnits, qtyBase: l.qtyBase })),
          prescriptionId: input.prescriptionId ?? null,
        },
        now,
      })
      return buildOrderView(ctx, order)
    },
  )
}

// ─────────────────────────────── Read / list ────────────────────────────────

export interface StaffOrderFilters {
  status?: string
  source?: string
  fulfillmentType?: string
  customerId?: string
  q?: string
  from?: string
  to?: string
  active?: boolean
  limit?: number
  offset?: number
}

export function listStaffOrders(
  ctx: ServiceContext,
  filters: StaffOrderFilters = {},
): { items: OrderView[]; total: number; limit: number; offset: number } {
  assertViewAccess(ctx)
  return withImmediate(ctx.db, () => {
    reconcileAllOrders(ctx)
    const db = ctx.db
    const storeId = ctx.actor.storeId
    const where: string[] = ['store_id = ?']
    const params: unknown[] = [storeId]
    if (filters.status) {
      const statuses = filters.status
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
      if (statuses.length === 0 || statuses.some((s) => !(ORDER_STATUSES as readonly string[]).includes(s))) {
        throw badRequest('VALIDATION_ERROR', `status must be one of: ${ORDER_STATUSES.join(', ')}`, { field: 'status', allowed: ORDER_STATUSES })
      }
      where.push(`status IN (${statuses.map(() => '?').join(',')})`)
      params.push(...statuses)
    }
    if (filters.active === true) {
      where.push(`status IN (${ACTIVE_STATUSES.map(() => '?').join(',')})`)
      params.push(...ACTIVE_STATUSES)
    }
    if (filters.source) {
      if (!(ORDER_SOURCES as readonly string[]).includes(filters.source)) throw badRequest('VALIDATION_ERROR', `source must be one of: ${ORDER_SOURCES.join(', ')}`)
      where.push('source = ?')
      params.push(filters.source)
    }
    if (filters.fulfillmentType) {
      if (!(ORDER_FULFILLMENT as readonly string[]).includes(filters.fulfillmentType)) throw badRequest('VALIDATION_ERROR', `fulfillmentType must be one of: ${ORDER_FULFILLMENT.join(', ')}`)
      where.push('fulfillment_type = ?')
      params.push(filters.fulfillmentType)
    }
    if (filters.customerId) {
      where.push('customer_id = ?')
      params.push(filters.customerId)
    }
    for (const key of ['from', 'to'] as const) {
      if (filters[key] && !isIsoDate(filters[key]!)) throw badRequest('VALIDATION_ERROR', `${key} must be a real ISO date (YYYY-MM-DD)`)
    }
    if (filters.from && filters.to && filters.from > filters.to) throw badRequest('VALIDATION_ERROR', 'from must not be after to')
    if (filters.from) {
      where.push('order_date >= ?')
      params.push(filters.from)
    }
    if (filters.to) {
      where.push('order_date <= ?')
      params.push(filters.to)
    }
    if (filters.q && filters.q.trim()) {
      const like = `%${filters.q.trim().replace(/[\\%_]/g, '\\$&')}%`
      where.push("(order_no LIKE ? ESCAPE '\\' OR customer_name LIKE ? ESCAPE '\\' OR customer_phone LIKE ? ESCAPE '\\')")
      params.push(like, like, like)
    }
    const whereSql = where.join(' AND ')
    const total = (db.prepare(`SELECT COUNT(*) AS c FROM staff_orders WHERE ${whereSql}`).get(...(params as never[])) as { c: number }).c
    const { limit, offset } = pagination({ limit: filters.limit, offset: filters.offset })
    const rows = db
      .prepare(`SELECT * FROM staff_orders WHERE ${whereSql} ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`)
      .all(...(params as never[]), limit, offset) as unknown as StaffOrderRow[]
    return { items: rows.map((row) => buildOrderView(ctx, row)), total, limit, offset }
  })
}

export function getStaffOrder(ctx: ServiceContext, orderId: string): OrderView {
  assertViewAccess(ctx)
  return withImmediate(ctx.db, () => {
    settleOrder(ctx, orderId)
    return buildOrderView(ctx, getOrderRow(ctx.db, ctx.actor.storeId, orderId))
  })
}

// ─────────────────────────────── Update ────────────────────────────────────

export function updateStaffOrder(ctx: ServiceContext, orderId: string, input: StaffOrderUpdateRequest): OrderView {
  assertPermission(ctx, 'order.manage')
  return withImmediate(ctx.db, () => {
    const db = ctx.db
    const storeId = ctx.actor.storeId
    const now = ctx.now()
    const nowStr = now.toISOString()
    const bd = businessDate(ctx)
    const order = settleOrder(ctx, orderId)
    if (order.status === 'completed' || order.status === 'cancelled') {
      throw conflict('ORDER_CLOSED', `A ${order.status} order cannot be edited`, { orderId, status: order.status })
    }
    if (order.status === 'dispatched' && input.lines) {
      throw conflict('ORDER_DISPATCHED', 'Lines cannot be changed after dispatch', { orderId })
    }
    if (input.lines && order.status !== 'waiting') {
      throw conflict('ORDER_LINES_LOCKED', 'Lines can only be replaced while the order is waiting (no holds or fulfilment yet)', { orderId, status: order.status })
    }
    const next = {
      source: input.source ?? order.source,
      fulfillmentType: input.fulfillmentType ?? order.fulfillment_type,
      deliveryAddress: input.deliveryAddress === undefined ? order.delivery_address : input.deliveryAddress?.trim() || null,
      deliveryWindow: input.deliveryWindow === undefined ? order.delivery_window : input.deliveryWindow?.trim() || null,
      consentContact: input.consentContact === undefined ? order.consent_contact === 1 : input.consentContact,
      consentNote: input.consentNote === undefined ? order.consent_note : input.consentNote?.trim() || null,
      notes: input.notes === undefined ? order.notes : input.notes?.trim() || null,
      prescriptionId: input.prescriptionId === undefined ? order.prescription_id : input.prescriptionId ?? null,
      customerId: order.customer_id,
      customerName: order.customer_name,
      customerPhone: order.customer_phone,
    }
    if ((next.source === 'whatsapp' || next.source === 'sms') && !next.consentContact) {
      throw badRequest('CONSENT_REQUIRED', 'Orders received by messaging require recorded customer consent to contact', { source: next.source })
    }
    if (next.fulfillmentType === 'delivery' && !next.deliveryAddress) {
      throw badRequest('DELIVERY_ADDRESS_REQUIRED', 'A delivery address is required for delivery orders')
    }
    if (input.prescriptionId !== undefined && next.prescriptionId) {
      const rx = db.prepare('SELECT id FROM prescriptions WHERE id = ? AND store_id = ?').get(next.prescriptionId, storeId)
      if (!rx) throw notFound('Prescription')
    }
    if (input.customerId !== undefined) {
      if (input.customerId) {
        const customer = getCustomerRow(db, storeId, input.customerId)
        if (!customer.active) throw conflict('CUSTOMER_INACTIVE', 'This customer is inactive and cannot be linked to an order', { customerId: customer.id })
        const deposits = getOrderDeposits(db, storeId, orderId)
        if (deposits.length > 0 && order.customer_id && order.customer_id !== customer.id) {
          throw conflict('CUSTOMER_LOCKED', 'The customer cannot be changed after a deposit receipt has been linked (it holds the customer advance)', {
            customerId: order.customer_id,
            depositCount: deposits.length,
          })
        }
        next.customerId = customer.id
        if (input.customerName === undefined && !order.customer_name) next.customerName = customer.name
        if (input.customerPhone === undefined && !order.customer_phone) next.customerPhone = customer.phone ?? order.customer_phone
      } else {
        if (getOrderDeposits(db, storeId, orderId).length > 0) {
          throw conflict('CUSTOMER_LOCKED', 'A customer is required when the order has deposit receipts; the deposit holds the customer advance', { orderId })
        }
        next.customerId = null
      }
    }
    if (input.customerName !== undefined) {
      if (input.customerName !== null && !input.customerName.trim()) throw badRequest('VALIDATION_ERROR', 'Caller name cannot be empty')
      next.customerName = (input.customerName ?? '').trim() || next.customerName
    }
    if (input.customerPhone !== undefined) next.customerPhone = validatePhone(input.customerPhone ?? '')
    if (!next.customerName) throw badRequest('VALIDATION_ERROR', 'Caller name is required for a staff-entered order')

    const beforeLines = getOrderLines(db, orderId)
    let replacedLines: ResolvedLine[] | null = null
    if (input.lines) {
      const seenProducts = new Set<string>()
      replacedLines = []
      for (const line of input.lines) {
        if (seenProducts.has(line.productId)) throw badRequest('DUPLICATE_ORDER_LINE', 'A product can appear only once on an order; adjust its quantity instead', { productId: line.productId })
        seenProducts.add(line.productId)
        replacedLines.push(resolveOrderLine(db, storeId, bd, line))
      }
      db.prepare('DELETE FROM staff_order_lines WHERE order_id = ?').run(orderId)
      replacedLines.forEach((line, index) => {
        db.prepare(
          `INSERT INTO staff_order_lines(id, order_id, line_no, product_id, unit_code, qty_units, qty_base, ready_qty_base, fulfilled_qty_base, notes, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)`,
        ).run(newId(), orderId, index + 1, line.product.id, line.unit.code, line.qtyUnits, line.qtyBase, line.notes, nowStr)
      })
    }
    db.prepare(
      `UPDATE staff_orders SET source = ?, customer_id = ?, customer_name = ?, customer_phone = ?, consent_contact = ?, consent_note = ?, fulfillment_type = ?,
         delivery_address = ?, delivery_window = ?, prescription_id = ?, notes = ?, updated_at = ? WHERE id = ? AND store_id = ?`,
    ).run(
      next.source,
      next.customerId,
      next.customerName,
      next.customerPhone,
      next.consentContact ? 1 : 0,
      next.consentNote,
      next.fulfillmentType,
      next.deliveryAddress,
      next.deliveryWindow,
      next.prescriptionId,
      next.notes,
      nowStr,
      orderId,
      storeId,
    )
    writeOrderEvent(db, order, 'updated', ctx.actor.userId, null, {
      changed: Object.keys(input).filter((k) => k !== 'lines'),
      linesReplaced: Boolean(replacedLines),
      prescriptionId: next.prescriptionId,
    }, now)
    writeAudit(db, {
      storeId,
      actorUserId: ctx.actor.userId,
      action: 'staff_order.updated',
      entityType: 'staff_order',
      entityId: orderId,
      before: {
        source: order.source,
        fulfillmentType: order.fulfillment_type,
        customerId: order.customer_id,
        consentContact: order.consent_contact === 1,
        prescriptionId: order.prescription_id,
        lines: beforeLines.map((l) => ({ productId: l.product_id, unitCode: l.unit_code, qtyUnits: l.qty_units, qtyBase: l.qty_base })),
      },
      after: {
        source: next.source,
        fulfillmentType: next.fulfillmentType,
        customerId: next.customerId,
        consentContact: next.consentContact,
        prescriptionId: next.prescriptionId,
        lines: replacedLines
          ? replacedLines.map((l) => ({ productId: l.product.id, unitCode: l.unit.code, qtyUnits: l.qtyUnits, qtyBase: l.qtyBase }))
          : beforeLines.map((l) => ({ productId: l.product_id, unitCode: l.unit_code, qtyUnits: l.qty_units, qtyBase: l.qty_base })),
      },
      now,
    })
    return buildOrderView(ctx, getOrderRow(db, storeId, orderId))
  })
}

// ─────────────────────────────── Readiness ──────────────────────────────────

export function setStaffOrderReadiness(ctx: ServiceContext, orderId: string, input: StaffOrderReadyRequest = {}): OrderView {
  assertPermission(ctx, 'order.manage')
  return withImmediate(ctx.db, () => {
    const db = ctx.db
    const storeId = ctx.actor.storeId
    const now = ctx.now()
    const bd = businessDate(ctx)
    const order = settleOrder(ctx, orderId)
    if (order.status === 'cancelled') throw conflict('ORDER_CANCELLED', 'A cancelled order cannot be readied', { orderId })
    if (order.status === 'completed') throw conflict('ORDER_COMPLETED', 'A completed order cannot be readied', { orderId })
    if (order.status === 'dispatched') throw conflict('ORDER_DISPATCHED', 'Readiness cannot be changed after dispatch; complete the order with a bill', { orderId })
    const lines = getOrderLines(db, orderId)
    const factorByLine = new Map<string, number>()
    for (const line of lines) {
      const unit = getProductUnits(db, line.product_id).find((u) => u.code === line.unit_code)
      factorByLine.set(line.id, unit?.factor_to_base ?? 1)
    }
    const before = lines.map((l) => ({ lineId: l.id, readyQtyBase: Number(l.ready_qty_base), readyQtyUnits: Number(l.ready_qty_base) / (factorByLine.get(l.id) ?? 1) }))
    if (input.lines && input.lines.length > 0) {
      const byId = new Map(lines.map((l) => [l.id, l]))
      const seen = new Set<string>()
      for (const entry of input.lines) {
        if (seen.has(entry.lineId)) throw badRequest('DUPLICATE_ORDER_LINE', 'A line can appear only once in a readiness update', { lineId: entry.lineId })
        seen.add(entry.lineId)
        const line = byId.get(entry.lineId)
        if (!line) throw badRequest('ORDER_LINE_NOT_FOUND', 'The line does not belong to this order', { lineId: entry.lineId, orderId })
        const factor = factorByLine.get(line.id) ?? 1
        const remainingBase = Number(line.qty_base) - Number(line.fulfilled_qty_base)
        if (!Number.isInteger(entry.readyUnits) || entry.readyUnits < 0) throw badRequest('INVALID_READY_QTY', 'readyUnits must be a non-negative whole number')
        if (entry.readyUnits * factor > remainingBase) {
          throw badRequest('READY_QTY_EXCEEDS_REQUEST', `readyUnits cannot exceed the remaining ${remainingBase / factor} units`, {
            lineId: line.id,
            remainingBase,
            factor,
            requestedReadyUnits: entry.readyUnits,
          })
        }
        setOrderLineReady(ctx, order, line, factor, entry.readyUnits * factor, now)
      }
    } else {
      // Auto: reserve as much as possible for every line, keeping existing holds.
      for (const line of lines) {
        const factor = factorByLine.get(line.id) ?? 1
        const remainingBase = Number(line.qty_base) - Number(line.fulfilled_qty_base)
        const currentReady = activeOrderReservations(db, storeId, orderId, line.product_id).reduce((sum, r) => sum + Number(r.qty_base), 0)
        const availableSaleable = listEligibleLots(db, storeId, line.product_id, bd).reduce((sum, lot) => sum + lot.saleable, 0)
        const wantUnits = Math.floor(Math.min(remainingBase, currentReady + availableSaleable) / factor)
        const desiredBase = wantUnits * factor
        if (desiredBase !== currentReady) setOrderLineReady(ctx, order, line, factor, desiredBase, now)
      }
    }
    const updated = reconcileOrder(ctx, getOrderRow(db, storeId, orderId), now)
    const afterLines = getOrderLines(db, orderId)
    writeOrderEvent(db, updated, 'ready_updated', ctx.actor.userId, null, {
      before,
      after: afterLines.map((l) => ({ lineId: l.id, readyQtyBase: Number(l.ready_qty_base), readyQtyUnits: Number(l.ready_qty_base) / (factorByLine.get(l.id) ?? 1) })),
      status: updated.status,
    }, now)
    writeAudit(db, {
      storeId,
      actorUserId: ctx.actor.userId,
      action: 'staff_order.readiness_updated',
      entityType: 'staff_order',
      entityId: orderId,
      before: { status: order.status, lines: before },
      after: {
        status: updated.status,
        lines: afterLines.map((l) => ({ lineId: l.id, readyQtyBase: Number(l.ready_qty_base), readyQtyUnits: Number(l.ready_qty_base) / (factorByLine.get(l.id) ?? 1) })),
        readyAt: updated.ready_at,
      },
      now,
    })
    return buildOrderView(ctx, updated)
  })
}

// ─────────────────────────────── Dispatch ──────────────────────────────────

export function dispatchStaffOrder(ctx: ServiceContext, orderId: string, input: StaffOrderDispatchRequest = {}): OrderView {
  assertPermission(ctx, 'order.manage')
  return withImmediate(ctx.db, () => {
    const db = ctx.db
    const storeId = ctx.actor.storeId
    const now = ctx.now()
    const nowStr = now.toISOString()
    const order = settleOrder(ctx, orderId)
    if (order.status === 'cancelled') throw conflict('ORDER_CANCELLED', 'A cancelled order cannot be dispatched', { orderId })
    if (order.status === 'completed') throw conflict('ORDER_COMPLETED', 'A completed order cannot be dispatched', { orderId })
    if (order.fulfillment_type !== 'delivery') {
      throw conflict('DISPATCH_NOT_ALLOWED', 'Pickup orders are completed at the counter and are not dispatched', { orderId, fulfillmentType: order.fulfillment_type })
    }
    if (order.status === 'dispatched') return buildOrderView(ctx, order)
    const lines = getOrderLines(db, orderId)
    if (order.status !== 'ready') {
      throw conflict('ORDER_NOT_READY', 'A delivery order must be fully ready before it can be dispatched', {
        orderId,
        status: order.status,
        readyQtyBase: lines.reduce((s, l) => s + Number(l.ready_qty_base), 0),
        remainingQtyBase: lines.reduce((s, l) => s + Math.max(0, Number(l.qty_base) - Number(l.fulfilled_qty_base)), 0),
      })
    }
    const basis = new Map<string, number>()
    for (const line of lines) basis.set(line.id, Math.max(0, Number(line.qty_base) - Number(line.fulfilled_qty_base)))
    const rxGate = evaluateOrderRx(ctx, order, lines, basis)
    if (!rxGate.ok) {
      throw conflict(rxGate.code ?? 'RX_VERIFICATION_REQUIRED', rxGate.message ?? 'Prescription verification is required before dispatch', {
        orderId,
        rxGate,
      })
    }
    db.prepare("UPDATE staff_orders SET status = 'dispatched', dispatched_at = ?, ready_at = COALESCE(ready_at, ?), updated_at = ? WHERE id = ? AND store_id = ?").run(nowStr, nowStr, nowStr, orderId, storeId)
    writeOrderEvent(db, order, 'dispatched', ctx.actor.userId, input.note?.trim() || null, { deliveryAddress: order.delivery_address, deliveryWindow: order.delivery_window }, now)
    writeAudit(db, {
      storeId,
      actorUserId: ctx.actor.userId,
      action: 'staff_order.dispatched',
      entityType: 'staff_order',
      entityId: orderId,
      before: { status: 'ready' },
      after: { status: 'dispatched', dispatchedAt: nowStr, deliveryAddress: order.delivery_address, deliveryWindow: order.delivery_window },
      metadata: { note: input.note?.trim() || null },
      now,
    })
    return buildOrderView(ctx, getOrderRow(db, storeId, orderId))
  })
}

// ─────────────────────────────── Cancel ────────────────────────────────────

export function cancelStaffOrder(ctx: ServiceContext, orderId: string, input: StaffOrderCancelRequest = {}): OrderView {
  assertPermission(ctx, 'order.manage')
  return withImmediate(ctx.db, () => {
    const db = ctx.db
    const storeId = ctx.actor.storeId
    const now = ctx.now()
    const nowStr = now.toISOString()
    const order = settleOrder(ctx, orderId)
    if (order.status === 'cancelled') return buildOrderView(ctx, order)
    if (order.status === 'completed') throw conflict('ORDER_COMPLETED', 'Completed orders cannot be cancelled; reverse the linked invoice through a sales return', { orderId, saleId: order.sale_id })
    if (order.status === 'dispatched') {
      throw conflict('ORDER_DISPATCHED', 'A dispatched delivery cannot be cancelled; complete it with a bill or reverse the invoice through a sales return', { orderId, dispatchedAt: order.dispatched_at })
    }
    const lines = getOrderLines(db, orderId)
    const releasedByProduct: Array<{ productId: string; qtyBase: number }> = []
    let releasedTotal = 0
    for (const line of lines) {
      const released = releaseOrderLineReservations(ctx, order, line.product_id, now)
      if (released > 0) releasedByProduct.push({ productId: line.product_id, qtyBase: released })
      releasedTotal += released
    }
    const reason = input.reason?.trim() || null
    db.prepare("UPDATE staff_orders SET status = 'cancelled', cancelled_at = ?, cancelled_by = ?, cancel_reason = ?, ready_at = NULL, updated_at = ? WHERE id = ? AND store_id = ?").run(
      nowStr,
      ctx.actor.userId,
      reason,
      nowStr,
      orderId,
      storeId,
    )
    db.prepare('UPDATE staff_order_lines SET ready_qty_base = 0 WHERE order_id = ?').run(orderId)
    const deposits = getOrderDeposits(db, storeId, orderId)
    writeOrderEvent(db, order, 'cancelled', ctx.actor.userId, reason, {
      releasedQtyBase: releasedTotal,
      releasedByProduct,
      depositsRemainAsAdvancePaise: deposits.reduce((sum, d) => sum + Number(d.amount_paise), 0),
    }, now)
    writeAudit(db, {
      storeId,
      actorUserId: ctx.actor.userId,
      action: 'staff_order.cancelled',
      entityType: 'staff_order',
      entityId: orderId,
      reason,
      before: { status: order.status, readyQtyBase: order.status === 'ready' ? lines.reduce((s, l) => s + Number(l.ready_qty_base), 0) : undefined },
      after: {
        status: 'cancelled',
        releasedQtyBase: releasedTotal,
        releasedByProduct,
        // Cancellation does not move money: deposit receipts stay as unapplied customer advances.
        depositsRemainAsAdvancePaise: deposits.reduce((sum, d) => sum + Number(d.amount_paise), 0),
      },
      now,
    })
    return buildOrderView(ctx, getOrderRow(db, storeId, orderId))
  })
}

// ─────────────────────────────── Deposits ──────────────────────────────────

interface OrderCustomerResolution {
  customerId: string
  customer: CustomerRow
  created: boolean
}

/**
 * Ensure the order has a customer so a finance customer receipt can be linked.
 * Links a unique active customer by phone digits, else creates a minimal
 * customer from the caller name/phone (consent flag copied on creation).
 * Ambiguous phone matches require the staff member to pick `customerId` first.
 */
function ensureOrderCustomer(ctx: ServiceContext, order: StaffOrderRow, now: Date): OrderCustomerResolution {
  const db = ctx.db
  const storeId = ctx.actor.storeId
  if (order.customer_id) {
    const customer = getCustomerRow(db, storeId, order.customer_id)
    if (!customer.active) throw conflict('CUSTOMER_INACTIVE', 'The linked customer is inactive', { customerId: customer.id })
    return { customerId: customer.id, customer, created: false }
  }
  const digits = phoneDigits(order.customer_phone)
  const candidates = (db.prepare('SELECT * FROM customers WHERE store_id = ? AND active = 1').all(storeId) as unknown as CustomerRow[]).filter(
    (c) => c.phone && phoneDigits(c.phone) === digits,
  )
  if (candidates.length > 1) {
    throw conflict('CUSTOMER_AMBIGUOUS', 'More than one customer matches this phone number; choose the customer on the order before taking a deposit', {
      phone: order.customer_phone,
      customerIds: candidates.map((c) => c.id),
    })
  }
  let customer: CustomerRow
  let created = false
  if (candidates.length === 1) {
    customer = candidates[0]
  } else {
    const id = newId()
    const nowStr = now.toISOString()
    db.prepare(
      `INSERT INTO customers(id, store_id, name, phone, gstin, customer_type, state_code, address, credit_limit_paise, active, consent_reminders, notes, created_at, updated_at)
       VALUES (?, ?, ?, ?, NULL, 'individual', NULL, NULL, 0, 1, ?, ?, ?, ?)`,
    ).run(id, storeId, order.customer_name, order.customer_phone, order.consent_contact === 1 ? 1 : 0, `Created from staff order ${order.order_no}`, nowStr, nowStr)
    customer = getCustomerRow(db, storeId, id)
    created = true
    writeAudit(db, {
      storeId,
      actorUserId: ctx.actor.userId,
      action: 'customer.created',
      entityType: 'customer',
      entityId: id,
      after: { name: order.customer_name, phone: order.customer_phone, consentReminders: order.consent_contact === 1, source: 'staff_order', orderId: order.id },
      now,
    })
  }
  db.prepare('UPDATE staff_orders SET customer_id = ?, updated_at = ? WHERE id = ? AND store_id = ?').run(customer.id, now.toISOString(), order.id, storeId)
  const linked = getOrderRow(db, storeId, order.id)
  writeOrderEvent(db, linked, 'customer_linked', ctx.actor.userId, null, { customerId: customer.id, created }, now)
  writeAudit(db, {
    storeId,
    actorUserId: ctx.actor.userId,
    action: 'staff_order.customer_linked',
    entityType: 'staff_order',
    entityId: order.id,
    after: { customerId: customer.id, customerName: customer.name, created },
    now,
  })
  return { customerId: customer.id, customer, created }
}

export interface StaffOrderDepositResult extends OrderView {
  /** The finance payment receipt just recorded / replayed for this deposit. */
  depositPayment: { paymentId: string; ledgerEntryId: string; amountPaise: number; mode: string; reference: string | null; unappliedPaise: number }
}

/**
 * POST /api/staff-orders/:id/deposits — record a customer advance/prepayment
 * against an order (finance customer receipt via createPayment; cash lands in
 * the open shift). The order caller is linked or saved as a minimal customer
 * when needed. Idempotent on `idempotencyKey`; a different payload under the
 * same key is 409 IDEMPOTENCY_CONFLICT.
 */
export function recordStaffOrderDeposit(ctx: ServiceContext, orderId: string, input: StaffOrderDepositRequest): StaffOrderDepositResult {
  assertPermission(ctx, 'payment.manage')
  const { idempotencyKey, ...payload } = input
  const storeId = ctx.actor.storeId
  return withIdempotentOperation(
    ctx.db,
    { storeId, key: idempotencyKey, operationType: 'staff_order.deposit', payload: { orderId, ...payload }, now: ctx.now() },
    () => {
      const db = ctx.db
      const now = ctx.now()
      const order = settleOrder(ctx, orderId)
      if (order.status === 'cancelled') throw conflict('ORDER_CANCELLED', 'A deposit cannot be recorded on a cancelled order', { orderId })
      if (order.status === 'completed') throw conflict('ORDER_COMPLETED', 'A deposit cannot be recorded on a completed order', { orderId })
      if (!Number.isInteger(input.amountPaise) || input.amountPaise <= 0) throw badRequest('INVALID_AMOUNT', 'Deposit amount must be a positive integer paise value')
      if (!(DEPOSIT_MODES as readonly string[]).includes(input.mode)) throw badRequest('VALIDATION_ERROR', `mode must be one of: ${DEPOSIT_MODES.join(', ')}`)
      const resolved = ensureOrderCustomer(ctx, order, now)
      const reference = input.reference?.trim() || null
      const paymentKey = `so-deposit:${orderId}:${idempotencyKey}`.slice(0, 200)
      // createPayment requires payment.manage (checked above). It writes the negative customer
      // ledger entry, the payments row, a cash movement on the open shift for cash, and audit.
      const payment = createPayment(ctx, {
        partyType: 'customer',
        partyId: resolved.customerId,
        amountPaise: input.amountPaise,
        mode: input.mode as PaymentMode,
        reference: reference ?? `Deposit ${order.order_no}`,
        idempotencyKey: paymentKey,
      }) as {
        payment: { id: string; unappliedPaise: number; mode: string; reference: string | null }
        entryId: string
        unappliedPaise: number
      }
      const depositId = newId()
      db.prepare(
        `INSERT INTO staff_order_deposits(id, store_id, order_id, amount_paise, mode, reference, note, payment_id, ledger_entry_id, received_by, received_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(depositId, storeId, orderId, input.amountPaise, input.mode, reference, input.note?.trim() || null, payment.payment.id, payment.entryId, ctx.actor.userId, now.toISOString())
      writeOrderEvent(db, order, 'deposit_recorded', ctx.actor.userId, input.note?.trim() || null, {
        depositId,
        amountPaise: input.amountPaise,
        mode: input.mode,
        reference,
        paymentId: payment.payment.id,
        customerId: resolved.customerId,
        autoAllocatedPaise: input.amountPaise - Number(payment.unappliedPaise ?? payment.payment.unappliedPaise ?? input.amountPaise),
      }, now)
      writeAudit(db, {
        storeId,
        actorUserId: ctx.actor.userId,
        action: 'staff_order.deposit_recorded',
        entityType: 'staff_order',
        entityId: orderId,
        after: {
          depositId,
          orderNo: order.order_no,
          amountPaise: input.amountPaise,
          mode: input.mode,
          reference,
          paymentId: payment.payment.id,
          ledgerEntryId: payment.entryId,
          customerId: resolved.customerId,
          customerCreated: resolved.created,
        },
        now,
      })
      const view = buildOrderView(ctx, getOrderRow(db, storeId, orderId))
      return {
        ...view,
        depositPayment: {
          paymentId: payment.payment.id,
          ledgerEntryId: payment.entryId,
          amountPaise: input.amountPaise,
          mode: input.mode,
          reference,
          unappliedPaise: Number(payment.unappliedPaise ?? payment.payment.unappliedPaise ?? 0),
        },
      }
    },
  )
}

/**
 * Apply the order's unapplied deposit receipts to a newly linked sale's
 * customer ledger entries (credit tenders). Inserts allocation rows (same
 * shape as finance applyPaymentAllocations) and audits `payment.allocated`;
 * unapplied value is always derived from the payment's allocations. Returns
 * the amount applied to this sale.
 */
function applyOrderDepositsToSale(
  ctx: ServiceContext,
  order: StaffOrderRow,
  saleId: string,
  now: Date,
  linkReason: string,
): { appliedPaise: number; allocations: Array<{ paymentId: string; entryId: string; amountPaise: number }> } {
  const db = ctx.db
  const storeId = ctx.actor.storeId
  if (!order.customer_id) return { appliedPaise: 0, allocations: [] }
  const entries = db
    .prepare("SELECT id, amount_paise, doc_date FROM ledger_entries WHERE store_id = ? AND party_type = 'customer' AND party_id = ? AND doc_type = 'sale' AND doc_id = ? ORDER BY rowid ASC")
    .all(storeId, order.customer_id, saleId) as Array<{ id: string; amount_paise: number; doc_date: string }>
  if (entries.length === 0) return { appliedPaise: 0, allocations: [] }
  const outstanding = entries.map((e) => {
    const allocated = Number((db.prepare('SELECT COALESCE(SUM(amount_paise), 0) AS q FROM allocations WHERE entry_id = ?').get(e.id) as { q: number }).q ?? 0)
    return { entryId: e.id, docDate: e.doc_date, outstanding: Math.max(0, Number(e.amount_paise) - allocated) }
  })
  const deposits = getOrderDeposits(db, storeId, order.id)
  const allocations: Array<{ paymentId: string; entryId: string; amountPaise: number }> = []
  let appliedPaise = 0
  for (const d of deposits) {
    const payment = db.prepare('SELECT id, amount_paise, business_date FROM payments WHERE id = ? AND store_id = ?').get(d.payment_id, storeId) as
      | { id: string; amount_paise: number; business_date: string }
      | undefined
    if (!payment) continue
    const alreadyAllocated = Number((db.prepare('SELECT COALESCE(SUM(amount_paise), 0) AS q FROM allocations WHERE payment_id = ?').get(payment.id) as { q: number }).q ?? 0)
    let unapplied = Number(payment.amount_paise) - alreadyAllocated
    if (unapplied <= 0) continue
    for (const entry of outstanding) {
      if (unapplied <= 0) break
      if (entry.outstanding <= 0) continue
      // Finance invariant: a payment can only be allocated to bills dated on/before the payment date.
      if (payment.business_date < entry.docDate) continue
      const take = Math.min(unapplied, entry.outstanding)
      if (take <= 0) continue
      db.prepare('INSERT INTO allocations(id, payment_id, entry_id, amount_paise, created_at) VALUES (?, ?, ?, ?, ?)').run(newId(), payment.id, entry.entryId, take, now.toISOString())
      allocations.push({ paymentId: payment.id, entryId: entry.entryId, amountPaise: take })
      unapplied -= take
      entry.outstanding -= take
      appliedPaise += take
      writeAudit(db, {
        storeId,
        actorUserId: ctx.actor.userId,
        action: 'payment.allocated',
        entityType: 'payment',
        entityId: payment.id,
        after: {
          paymentId: payment.id,
          allocations: [{ entryId: entry.entryId, amountPaise: take }],
          unappliedAfterPaise: unapplied,
          source: 'staff_order_deposit',
          orderId: order.id,
          saleId,
        },
        now,
      })
    }
  }
  if (appliedPaise > 0) {
    writeOrderEvent(db, order, 'deposit_applied', ctx.actor.userId, null, { saleId, appliedPaise, allocations, linkReason }, now)
  }
  return { appliedPaise, allocations }
}

// ─────────────────────────────── Complete ──────────────────────────────────

interface CompleteLinkContext {
  order: StaffOrderRow
  saleId: string
  saleRow: { id: string; status: string; customer_id: string | null; invoice_no: string; total_paise: number; business_date: string; sold_at: string; prescription_id: string | null }
  qtyByLine: Map<string, number>
  saleLineByProduct: Map<string, { id: string; qtyBase: number; prescriptionLineId?: string | null }>
}

/**
 * Link one posted sale to the order inside the caller's transaction, update
 * cumulative fulfilment, release surplus order holds, apply deposits, derive
 * the lifecycle status and audit. Shared by new-sale and existing-sale paths.
 */
function linkSaleToOrder(
  ctx: ServiceContext,
  order: StaffOrderRow,
  sale: CompleteLinkContext['saleRow'],
  qtyByLine: Map<string, number>,
  saleLineByProduct: Map<string, { id: string; qtyBase: number }>,
  options: { applyDeposit: boolean },
  now: Date,
): { view: OrderView; depositAppliedPaise: number; completed: boolean } {
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const nowStr = now.toISOString()
  const existingLink = db.prepare('SELECT * FROM staff_order_sales WHERE order_id = ? AND sale_id = ?').get(order.id, sale.id) as StaffOrderSaleRow | undefined
  if (existingLink) {
    const view = buildOrderView(ctx, settleOrder(ctx, order.id))
    return { view, depositAppliedPaise: 0, completed: view.status === 'completed' }
  }
  const lines = getOrderLines(db, order.id)
  // 1. Release holds for fulfilled units not already consumed by the sale (e.g. an
  //    already-posted invoice that was billed from saleable stock), then reconcile
  //    ready quantities from the remaining active holds.
  for (const line of lines) {
    const qty = qtyByLine.get(line.id) ?? 0
    if (qty <= 0) continue
    const consumed = Number(
      (
        db
          .prepare(
            "SELECT COALESCE(SUM(qty_base), 0) AS q FROM reservations WHERE store_id = ? AND source_type = 'staff_order' AND source_id = ? AND product_id = ? AND status = 'consumed' AND consumed_sale_id = ?",
          )
          .get(storeId, order.id, line.product_id, sale.id) as { q: number }
      ).q ?? 0,
    )
    const releaseQty = qty - consumed
    if (releaseQty > 0) {
      releaseOrderReservationQty(ctx, order, line.product_id, releaseQty, now, `Staff order ${order.order_no} billed on ${sale.invoice_no}; surplus hold released`)
    }
  }
  // 2. Record the invoice link, then recompute cumulative fulfilment from posted linked sales.
  try {
    db.prepare('INSERT INTO staff_order_sales(id, store_id, order_id, sale_id, amount_paise, linked_by, linked_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      newId(),
      storeId,
      order.id,
      sale.id,
      Number(sale.total_paise),
      ctx.actor.userId,
      nowStr,
    )
  } catch (error) {
    // DB backstop for the one-invoice-one-order rule (uq_staff_order_sales_store_sale):
    // map a unique race to the same 409 the pre-check raises (no partial link writes).
    if (isUniqueStaffOrderSaleLinkError(error)) {
      const existing = db
        .prepare('SELECT id AS link_id, order_id FROM staff_order_sales WHERE store_id = ? AND sale_id = ? LIMIT 1')
        .get(storeId, sale.id) as { link_id: string; order_id: string } | undefined
      throw conflict('SALE_ALREADY_LINKED', 'This posted invoice is already linked to another staff order and cannot be linked twice', {
        saleId: sale.id,
        orderId: order.id,
        ...(existing ? { existingOrderId: existing.order_id, existingLinkId: existing.link_id } : {}),
      })
    }
    throw error
  }
  for (const line of lines) {
    const saleLine = saleLineByProduct.get(line.product_id)
    if (saleLine && (qtyByLine.get(line.id) ?? 0) > 0) {
      db.prepare('UPDATE staff_order_lines SET sale_line_id = ? WHERE id = ?').run(saleLine.id, line.id)
    }
  }
  let updated = reconcileOrder(ctx, order, now)
  // 3. Apply deposit receipts to the sale's customer ledger entry (credit tender), if any.
  let depositAppliedPaise = 0
  if (options.applyDeposit) {
    const applied = applyOrderDepositsToSale(ctx, updated, sale.id, now, 'sale_linked')
    depositAppliedPaise = applied.appliedPaise
    if (depositAppliedPaise > 0) updated = reconcileOrder(ctx, getOrderRow(db, storeId, order.id), now)
  }
  // 4. Latest linked invoice on the header; completed_at when all lines are fulfilled.
  const freshLines = getOrderLines(db, order.id)
  const allFulfilled = freshLines.length > 0 && freshLines.every((l) => Number(l.fulfilled_qty_base) >= Number(l.qty_base))
  const completedAt = allFulfilled ? updated.completed_at ?? nowStr : updated.completed_at
  db.prepare('UPDATE staff_orders SET sale_id = ?, linked_at = ?, completed_at = ?, updated_at = ? WHERE id = ? AND store_id = ?').run(
    sale.id,
    nowStr,
    completedAt,
    nowStr,
    order.id,
    storeId,
  )
  updated = getOrderRow(db, storeId, order.id)
  // 5. Event + audit.
  writeOrderEvent(db, updated, allFulfilled ? 'completed' : 'sale_linked', ctx.actor.userId, null, {
    saleId: sale.id,
    invoiceNo: sale.invoice_no,
    totalPaise: Number(sale.total_paise),
    fulfilledNow: Array.from(qtyByLine.entries()).map(([lineId, qtyBase]) => ({ lineId, qtyBase })),
    depositAppliedPaise,
    status: updated.status,
  }, now)
  writeAudit(db, {
    storeId,
    actorUserId: ctx.actor.userId,
    action: allFulfilled ? 'staff_order.completed' : 'staff_order.sale_linked',
    entityType: 'staff_order',
    entityId: order.id,
    before: { status: order.status, fulfilledQtyBase: lines.reduce((s, l) => s + Number(l.fulfilled_qty_base), 0) },
    after: {
      status: updated.status,
      saleId: sale.id,
      invoiceNo: sale.invoice_no,
      saleTotalPaise: Number(sale.total_paise),
      fulfilledByLine: Array.from(qtyByLine.entries()).map(([lineId, qtyBase]) => ({ lineId, qtyBase })),
      depositAppliedPaise,
      completedAt: updated.completed_at,
    },
    now,
  })
  return { view: buildOrderView(ctx, updated), depositAppliedPaise, completed: allFulfilled }
}

export interface StaffOrderCompleteResult extends OrderView {
  lastSale: {
    id: string
    invoiceNo: string
    totalPaise: number
    status: string
    businessDate: string
    tendersTotalPaise: number
    depositAppliedPaise: number
  } | null
  depositAppliedPaise: number
  duplicate?: boolean
}

/**
 * POST /api/staff-orders/:id/complete — link a posted invoice (`saleId`) or
 * post a new sale for the order (`sale`). New-sale items default to the
 * order's ready units and the order's holds for those products are consumed
 * by the sale. Unapplied deposits are added as a credit tender and allocated
 * to the new invoice (caller tenders sum to total − deposit, unless
 * `applyDeposit:false`). The whole operation (new sale + link + fulfilment +
 * allocations) is one transaction and idempotent on `idempotencyKey`.
 */
export function completeStaffOrder(ctx: ServiceContext, orderId: string, input: StaffOrderCompleteRequest): StaffOrderCompleteResult {
  assertPermission(ctx, 'order.manage')
  assertPermission(ctx, 'sale.create')
  const { idempotencyKey, ...payload } = input
  return withIdempotentOperation(
    ctx.db,
    { storeId: ctx.actor.storeId, key: idempotencyKey, operationType: 'staff_order.complete', payload: { orderId, ...payload }, now: ctx.now() },
    () => {
      const db = ctx.db
      const storeId = ctx.actor.storeId
      const now = ctx.now()
      const order = settleOrder(ctx, orderId)
      const lines = getOrderLines(db, orderId)
      const lineByProduct = new Map(lines.map((l) => [l.product_id, l]))
      if (order.status === 'cancelled') throw conflict('ORDER_CANCELLED', 'A cancelled order cannot be completed', { orderId })
      if (input.saleId && input.sale) throw badRequest('VALIDATION_ERROR', 'Provide either saleId or sale, not both')
      if (!input.saleId && !input.sale) throw badRequest('VALIDATION_ERROR', 'A saleId (link an existing invoice) or a sale payload (post a new invoice) is required')
      if (order.status === 'completed') {
        const linkedSale = input.saleId
          ? (db.prepare('SELECT id FROM staff_order_sales WHERE order_id = ? AND sale_id = ?').get(orderId, input.saleId) as { id: string } | undefined)
          : undefined
        if (linkedSale) {
          return { ...buildOrderView(ctx, order), lastSale: null, depositAppliedPaise: 0, duplicate: true }
        }
        throw conflict('ORDER_COMPLETED', 'This order is already completed', { orderId, saleId: order.sale_id })
      }

      // ── Existing posted invoice: link only ───────────────────────────────
      if (input.saleId) {
        const sale = db
          .prepare('SELECT id, status, customer_id, invoice_no, total_paise, business_date, sold_at, prescription_id FROM sales WHERE id = ? AND store_id = ?')
          .get(input.saleId, storeId) as CompleteLinkContext['saleRow'] | undefined
        if (!sale) throw notFound('Sale')
        if (sale.status !== 'posted') throw conflict('SALE_NOT_POSTED', 'Only a posted sale can be linked to an order', { saleId: sale.id, status: sale.status })
        if (order.customer_id && sale.customer_id !== order.customer_id) {
          throw conflict('SALE_CUSTOMER_MISMATCH', 'The invoice belongs to a different customer than this order', {
            orderCustomerId: order.customer_id,
            saleCustomerId: sale.customer_id,
            saleId: sale.id,
          })
        }
        const existingLink = db.prepare('SELECT id FROM staff_order_sales WHERE order_id = ? AND sale_id = ?').get(orderId, sale.id)
        if (existingLink) {
          return { ...buildOrderView(ctx, order), lastSale: null, depositAppliedPaise: 0, duplicate: true }
        }
        // One posted invoice can fulfil at most ONE staff order. Without this guard order B
        // could link the same invoice after order A, release its own holds and complete with
        // no sale for its goods (stock/fulfilment integrity bug). The DB also enforces
        // UNIQUE(sale_id) on staff_order_sales as a backstop.
        const otherLink = db
          .prepare(
            `SELECT sos.id AS link_id, sos.order_id AS order_id, so.order_no AS order_no FROM staff_order_sales sos
             JOIN staff_orders so ON so.id = sos.order_id AND so.store_id = sos.store_id
             WHERE sos.store_id = ? AND sos.sale_id = ? AND sos.order_id <> ? LIMIT 1`,
          )
          .get(storeId, sale.id, orderId) as { link_id: string; order_id: string; order_no: string } | undefined
        if (otherLink) {
          throw conflict('SALE_ALREADY_LINKED', 'This posted invoice is already linked to another staff order and cannot be linked twice', {
            saleId: sale.id,
            existingOrderId: otherLink.order_id,
            existingOrderNo: otherLink.order_no,
            existingLinkId: otherLink.link_id,
            orderId,
          })
        }
        const saleLines = db.prepare('SELECT id, product_id, qty_base, prescription_line_id FROM sale_lines WHERE sale_id = ? ORDER BY line_no ASC').all(sale.id) as Array<{ id: string; product_id: string; qty_base: number; prescription_line_id: string | null }>
        const qtyByLine = new Map<string, number>()
        const saleLineByProduct = new Map<string, { id: string; qtyBase: number; prescriptionLineId?: string | null }>()
        for (const sl of saleLines) {
          const line = lineByProduct.get(sl.product_id)
          if (!line) {
            throw conflict('ORDER_PRODUCT_MISMATCH', 'The invoice contains a product that is not on this order', { saleId: sale.id, productId: sl.product_id, orderId })
          }
          qtyByLine.set(line.id, (qtyByLine.get(line.id) ?? 0) + Number(sl.qty_base))
          saleLineByProduct.set(sl.product_id, { id: sl.id, qtyBase: Number(sl.qty_base), prescriptionLineId: sl.prescription_line_id })
        }
        if (qtyByLine.size === 0) throw conflict('ORDER_PRODUCT_MISMATCH', 'The invoice does not contain any product from this order', { saleId: sale.id, orderId })
        for (const line of lines) {
          const qty = qtyByLine.get(line.id) ?? 0
          const remaining = Number(line.qty_base) - Number(line.fulfilled_qty_base)
          if (qty > remaining) {
            throw conflict('ORDER_QTY_EXCEEDED', 'The invoice exceeds the remaining unordered quantity on a line', {
              orderId,
              lineId: line.id,
              productId: line.product_id,
              remainingQtyBase: remaining,
              saleQtyBase: qty,
              saleId: sale.id,
            })
          }
        }
        const basis = new Map<string, number>()
        for (const [lineId, qty] of qtyByLine) basis.set(lineId, qty)
        // A posted invoice already passed the Rx gate at sale commit and carries its own
        // prescription evidence: a restricted sale line has prescription_line_id set (the
        // prescription's authorised quantity was consumed by that very sale). For the link,
        // Rx is satisfied when EVERY restricted line being fulfilled is covered by such an
        // invoice line — this works even when the order has no prescription link of its own
        // (e.g. the caller sent the Rx after the call), and without re-checking "remaining"
        // quantity on a prescription the invoice has already consumed. Without that invoice
        // evidence, fall back to the order's prescription gate (or the invoice's prescription
        // id as the linked prescription) and surface its RX_* code.
        let rxGate = evaluateOrderRx(ctx, { ...order, prescription_id: order.prescription_id ?? sale.prescription_id }, lines, basis)
        if (!rxGate.ok && (rxGate.code ?? '').startsWith('RX_')) {
          const restrictedFulfilled = rxGate.lines.filter((l) => l.required && (qtyByLine.get(l.lineId) ?? 0) > 0)
          const invoiceCoversRx =
            restrictedFulfilled.length > 0 && restrictedFulfilled.every((l) => Boolean(saleLineByProduct.get(l.productId)?.prescriptionLineId))
          if (invoiceCoversRx) {
            rxGate = {
              ...rxGate,
              ok: true,
              code: null,
              message: null,
              lines: rxGate.lines.map((l) => (l.required ? { ...l, ok: true, note: 'Covered by the posted invoice prescription line' } : l)),
            }
          }
        }
        if (!rxGate.ok) {
          throw conflict(rxGate.code ?? 'RX_VERIFICATION_REQUIRED', rxGate.message ?? 'Prescription verification is required before this order can be fulfilled', { orderId, rxGate, saleId: sale.id })
        }
        const linked = linkSaleToOrder(ctx, order, sale, qtyByLine, saleLineByProduct, { applyDeposit: input.applyDeposit !== false }, now)
        return {
          ...linked.view,
          lastSale: {
            id: sale.id,
            invoiceNo: sale.invoice_no,
            totalPaise: Number(sale.total_paise),
            status: sale.status,
            businessDate: sale.business_date,
            tendersTotalPaise: Number((db.prepare('SELECT COALESCE(SUM(amount_paise), 0) AS q FROM tenders WHERE sale_id = ?').get(sale.id) as { q: number }).q ?? 0),
            depositAppliedPaise: linked.depositAppliedPaise,
          },
          depositAppliedPaise: linked.depositAppliedPaise,
        }
      }

      // ── Post a new sale for this order ───────────────────────────────────
      const saleInput = input.sale!
      const applyDeposit = input.applyDeposit !== false
      const items: Array<{ productId: string; unitCode: string; qtyUnits: number; lots?: Array<{ lotId: string; qtyBase: number }>; unitPricePaise?: number; discountPaise?: number }> = []
      if (saleInput.items && saleInput.items.length > 0) {
        const seen = new Set<string>()
        for (const item of saleInput.items) {
          const line = lineByProduct.get(item.productId)
          if (!line) throw conflict('ORDER_PRODUCT_MISMATCH', 'The bill contains a product that is not on this order', { productId: item.productId, orderId })
          if (seen.has(item.productId)) throw badRequest('DUPLICATE_SALE_ITEM', 'A product can appear only once in the bill items', { productId: item.productId })
          seen.add(item.productId)
          const unit = item.unitCode ? getProductUnit(db, line.product_id, item.unitCode) : getProductUnits(db, line.product_id).find((u) => u.code === line.unit_code)
          if (!unit || !unit.can_sell) throw conflict('UNIT_NOT_SELLABLE', 'The bill unit is not sellable for this product', { productId: line.product_id, unitCode: item.unitCode ?? line.unit_code })
          const remaining = Number(line.qty_base) - Number(line.fulfilled_qty_base)
          const qtyBase = item.qtyUnits * unit.factor_to_base
          if (qtyBase > remaining) {
            throw conflict('ORDER_QTY_EXCEEDED', 'The bill quantity exceeds the remaining unordered quantity on the order line', {
              orderId,
              lineId: line.id,
              productId: line.product_id,
              remainingQtyBase: remaining,
              saleQtyBase: qtyBase,
            })
          }
          items.push({ ...item, unitCode: unit.code })
        }
      } else {
        // Default: bill every line's currently ready units.
        for (const line of lines) {
          const factor = getProductUnits(db, line.product_id).find((u) => u.code === line.unit_code)?.factor_to_base ?? 1
          const remainingBase = Number(line.qty_base) - Number(line.fulfilled_qty_base)
          const iface = Math.min(remainingBase, Number(line.ready_qty_base))
          const readyUnits = Math.floor(iface / factor)
          if (readyUnits > 0) items.push({ productId: line.product_id, unitCode: line.unit_code, qtyUnits: readyUnits })
        }
        if (items.length === 0) {
          throw conflict('ORDER_NOT_READY', 'No ready units are available to bill; reserve stock or pass explicit sale items', { orderId, status: order.status })
        }
      }
      const qtyByLine = new Map<string, number>()
      for (const item of items) {
        const line = lineByProduct.get(item.productId)!
        const unit = getProductUnits(db, line.product_id).find((u) => u.code === item.unitCode)
        const qtyBase = item.qtyUnits * (unit?.factor_to_base ?? 1)
        qtyByLine.set(line.id, (qtyByLine.get(line.id) ?? 0) + qtyBase)
      }
      // Rx pre-check (createSale enforces the same gate again at commit).
      const rxBasis = new Map<string, number>()
      for (const [lineId, qty] of qtyByLine) rxBasis.set(lineId, qty)
      const rxGate = evaluateOrderRx(ctx, order, lines, rxBasis)
      if (!rxGate.ok) {
        throw conflict(rxGate.code ?? 'RX_VERIFICATION_REQUIRED', rxGate.message ?? 'Prescription verification is required before this order can be billed', { orderId, rxGate })
      }
      // Customer: an order linked to a saved customer always bills that customer;
      // otherwise the caller name/phone is the sale's inline snapshot.
      let customerId: string | undefined = order.customer_id ?? undefined
      let customerSnapshot: SaleRequest['customer']
      if (order.customer_id) {
        if (saleInput.customerId && saleInput.customerId !== order.customer_id) {
          throw conflict('SALE_CUSTOMER_MISMATCH', 'The bill customer does not match the customer on this order', { orderCustomerId: order.customer_id, saleCustomerId: saleInput.customerId })
        }
      } else {
        customerId = saleInput.customerId
        customerSnapshot = {
          name: order.customer_name,
          phone: order.customer_phone,
          ...(order.delivery_address ? { address: order.delivery_address } : {}),
          ...(saleInput.customer ?? {}),
        }
      }
      const prescriptionId = saleInput.prescriptionId ?? order.prescription_id ?? undefined
      if (prescriptionId && order.prescription_id && prescriptionId !== order.prescription_id) {
        throw conflict('RX_PRESCRIPTION_MISMATCH', 'The bill prescription does not match the prescription linked to this order', { orderPrescriptionId: order.prescription_id, salePrescriptionId: prescriptionId })
      }
      // Reservations to consume: this order's active holds for the billed products.
      const reservationIds = lines
        .filter((l) => (qtyByLine.get(l.id) ?? 0) > 0)
        .flatMap((l) => activeOrderReservations(db, storeId, orderId, l.product_id).map((r) => r.id))
      // Price the bill to know the payable (incl. optional round-off) for the deposit split.
      const quote = quoteSale(ctx, {
        items,
        customerId,
        ...(customerSnapshot ? { customer: customerSnapshot } : {}),
        prescriptionId,
        reservationIds: reservationIds.length > 0 ? reservationIds : undefined,
        billDiscountPaise: saleInput.billDiscountPaise,
        roundOff: saleInput.roundOff,
      })
      const totalPaise = quote.totals.totalPaise
      const deposits = getOrderDeposits(db, storeId, orderId)
      let unappliedDepositPaise = 0
      for (const d of deposits) {
        const allocated = Number((db.prepare('SELECT COALESCE(SUM(amount_paise), 0) AS q FROM allocations WHERE payment_id = ?').get(d.payment_id) as { q: number }).q ?? 0)
        unappliedDepositPaise += Math.max(0, Number(d.amount_paise) - allocated)
      }
      const depositToApply = applyDeposit && order.customer_id ? Math.min(unappliedDepositPaise, totalPaise) : 0
      const callerTenders = saleInput.tenders ?? []
      const callerTenderTotal = callerTenders.reduce((sum, t) => sum + t.amountPaise, 0)
      const expectedCallerTenders = totalPaise - depositToApply
      if (callerTenders.length === 0 && expectedCallerTenders > 0) {
        throw badRequest('TENDERS_REQUIRED', 'Explicit tender allocations are required to complete the order bill', {
          totalPaise,
          depositToApplyPaise: depositToApply,
          expectedTenderPaise: expectedCallerTenders,
        })
      }
      if (callerTenderTotal !== expectedCallerTenders) {
        throw badRequest('DEPOSIT_TENDER_MISMATCH', 'Tenders must add up to the invoice total minus any deposit applied to this order', {
          totalPaise,
          depositToApplyPaise: depositToApply,
          expectedTenderPaise: expectedCallerTenders,
          tendersTotalPaise: callerTenderTotal,
          shortfallPaise: Math.max(0, expectedCallerTenders - callerTenderTotal),
          excessPaise: Math.max(0, callerTenderTotal - expectedCallerTenders),
        })
      }
      const finalTenders: SaleRequest['tenders'] = [
        ...callerTenders.map((t) => ({ ...t })),
        ...(depositToApply > 0 ? [{ mode: 'credit' as const, amountPaise: depositToApply, reference: `Deposit applied ${order.order_no}` }] : []),
      ]
      if (finalTenders.length === 0) throw badRequest('TENDERS_REQUIRED', 'Explicit tender allocations are required to complete the order bill')
      const salePayload: SaleRequest = {
        idempotencyKey: `so-sale:${orderId}:${idempotencyKey}`.slice(0, 200),
        customerId,
        ...(customerSnapshot ? { customer: customerSnapshot } : {}),
        prescriptionId,
        reservationIds: reservationIds.length > 0 ? reservationIds : undefined,
        items,
        billDiscountPaise: saleInput.billDiscountPaise,
        roundOff: saleInput.roundOff,
        notes: saleInput.notes?.trim() ? saleInput.notes : `Staff order ${order.order_no}${order.source !== 'phone' ? ` (${order.source})` : ''}`,
        shiftId: saleInput.shiftId,
        tenders: finalTenders,
      } as SaleRequest
      // Server-internal cap: only this order's unapplied deposit (depositToApply) may be
      // covered by a credit tender; regular POS credit sales never receive this option.
      const posted: SaleView & { warnings: Array<Record<string, unknown>> } = createSale(ctx, salePayload, { advanceCreditCoverPaise: depositToApply })
      const saleRow = db
        .prepare('SELECT id, status, customer_id, invoice_no, total_paise, business_date, sold_at, prescription_id FROM sales WHERE id = ?')
        .get(posted.sale.id) as CompleteLinkContext['saleRow']
      const saleLines = db.prepare('SELECT id, product_id, qty_base FROM sale_lines WHERE sale_id = ? ORDER BY line_no ASC').all(saleRow.id) as Array<{ id: string; product_id: string; qty_base: number }>
      const saleLineByProduct = new Map<string, { id: string; qtyBase: number }>()
      for (const sl of saleLines) saleLineByProduct.set(sl.product_id, { id: sl.id, qtyBase: Number(sl.qty_base) })
      const linked = linkSaleToOrder(ctx, order, saleRow, qtyByLine, saleLineByProduct, { applyDeposit }, now)
      return {
        ...linked.view,
        lastSale: {
          id: saleRow.id,
          invoiceNo: saleRow.invoice_no,
          totalPaise: Number(saleRow.total_paise),
          status: saleRow.status,
          businessDate: saleRow.business_date,
          tendersTotalPaise: finalTenders.reduce((sum, t) => sum + t.amountPaise, 0),
          depositAppliedPaise: linked.depositAppliedPaise,
        },
        depositAppliedPaise: linked.depositAppliedPaise,
      }
    },
  )
}
